#!/usr/bin/env python3
"""Serve only published work-all APKs and IPAs to short-lived QR links issued over SSH.

Android: the APK over plain HTTP on the work server's own address. iPhone: iOS installs an in-house app only through
an itms-services link to a manifest, with the manifest and the IPA both on HTTPS with a publicly trusted certificate,
so the iPhone links name --ios-base (the company proxy's https://<name>, which forwards to this service) instead.
"""
import argparse
import hashlib
import html
import http.server
import ipaddress
import json
import os
from pathlib import Path
import posixpath
import pwd
import re
import secrets
import shutil
import socket
import socketserver
import struct
import sys
import tarfile
import threading
import time
from urllib.parse import quote, urlsplit
from xml.sax.saxutils import escape

SOCKET = Path('/run/work-all-android/install.sock')
APK_DIR = Path('/srv/work-all/android')
IPA_DIR = Path('/srv/work-all/ios')
ALLOW = Path('/srv/work-all/phone-users')
TOKEN = re.compile(r'[A-Za-z0-9_-]{43}')
APK_PATH = re.compile(r'/android/([A-Za-z0-9_-]{43})/(work-all-[0-9]+\.apk)')
IOS_PATH = re.compile(r'/ios/([A-Za-z0-9_-]{43})/(manifest\.plist|work-all-[0-9]+\.ipa)')
MAX_APK = 100 * 1024 * 1024
MAX_IPA = 200 * 1024 * 1024
VERSION = re.compile(r'[0-9]{1,9}(\.[0-9]{1,9}){1,3}')
BUNDLE = re.compile(r'[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+')
SITE_SSO_PATH = re.compile(r'/site/sso')
# 오류 신고: a report token for a PC without one, and the report itself (both passed to the root helper, which
# holds the signing key; this service never sees it).
SITE_REPORT_TOKEN_PATH = re.compile(r'/site/report-token')
SITE_REPORT_PATH = re.compile(r'/site/report')
# manifest.json.sig: the manifest's Ed25519 signature (app/tools/sign-manifest.js), which the app checks on an update
# fetched through AI Flow; served under the same rules as the manifest.
RELEASE_PATH = re.compile(r'/release/(manifest\.json|manifest\.json\.sig|app-[0-9]{14}\.tar\.gz)')
MAX_SIG = 1024
INSTALLER_PATH = re.compile(r'/download/work-all-Setup\.exe')
LANDING = """<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark"><title>work-all 설치</title>
<style>
:root{--background:#fff;--surface:#fafafa;--foreground:#1b1b19;--muted:#63635f;--border:#e4e4e3;--border-subtle:#eeeeed;
--primary:#0e2b58;--primary-hover:#16396f;--primary-fg:#fff;--line:#fafaf9;--glow:#e8eef7;--mark-a:#bed600;--mark-b:#2ba6cb}
@media (prefers-color-scheme:dark){:root{--background:#121312;--surface:#1a1b1a;--foreground:#f1f1ef;--muted:#a5a5a1;
--border:#2e2f2e;--border-subtle:#262726;--primary:#7ba1d6;--primary-hover:#93b3e0;--primary-fg:#0c1626;--line:#191a19;--glow:#182029}}
*{box-sizing:border-box}
body{margin:0;background:var(--background);color:var(--foreground);font:14px/20px 'Pretendard Variable',Pretendard,system-ui,
-apple-system,'Segoe UI','Malgun Gothic',sans-serif;word-break:keep-all}
.shell{position:relative;display:flex;min-height:100dvh;flex-direction:column;align-items:center;padding:24px 16px;overflow:hidden}
.backdrop{position:absolute;inset:0;pointer-events:none;background-image:linear-gradient(to right,var(--line) 1px,transparent 1px),
linear-gradient(to bottom,var(--line) 1px,transparent 1px);background-size:2.375rem 2.375rem}
.glow{position:absolute;border-radius:50%;background:var(--glow);filter:blur(64px)}
.glow.a{top:-10rem;right:-8rem;width:32rem;height:32rem}.glow.b{bottom:-10rem;left:-8rem;width:28rem;height:28rem}
.stack{position:relative;margin:auto 0;display:flex;width:100%;max-width:26rem;flex-direction:column;gap:24px}
.lockup{display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center}
.lockup svg{width:64px;height:64px}
.name{font-size:30px;line-height:36px;font-weight:600}.sub{margin-top:2px;font-size:12px;line-height:16px;color:var(--muted)}
.card{border:1px solid var(--border);border-radius:8px;background:var(--surface)}
.head{display:flex;flex-direction:column;gap:4px;padding:16px 20px;border-bottom:1px solid var(--border-subtle)}
h1{margin:0;font-size:16px;line-height:24px;font-weight:600}.desc{margin:0;color:var(--muted)}
.body{display:flex;flex-direction:column;gap:16px;padding:16px 20px}
.get{display:flex;height:44px;align-items:center;justify-content:center;border-radius:8px;background:var(--primary);
color:var(--primary-fg);font-weight:500;text-decoration:none}
.get:hover{background:var(--primary-hover)}.get:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.meta{margin:-8px 0 0;text-align:center;font-size:12px;line-height:16px;color:var(--muted)}
.none{margin:0;padding:12px;border:1px solid var(--border);border-radius:8px;color:var(--muted)}
h2{margin:0;font-size:14px;line-height:20px;font-weight:600}
ol{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:6px}
.foot{text-align:center;font-size:12px;line-height:16px;color:var(--muted)}
@media (min-width:640px){.shell{padding:48px 24px}}
</style></head><body><main class="shell">
<div class="backdrop" aria-hidden="true"><div class="glow a"></div><div class="glow b"></div></div>
<div class="stack">
<div class="lockup"><svg viewBox="0 0 342 342" aria-hidden="true" focusable="false"><defs><linearGradient id="mark" x1="0%" y1="0%"
x2="100%" y2="100%"><stop offset="0%" stop-color="var(--mark-a)"/><stop offset="100%" stop-color="var(--mark-b)"/></linearGradient></defs>
<g transform="translate(169,0)"><path fill="url(#mark)" fill-rule="evenodd" clip-rule="evenodd" d="M0 0 C2.63 -0.19 2.63 -0.19 5 0 C8.38 7.28 11.52 14.61 14.47 22.07 C15.09 23.64 15.09 23.64 15.73 25.24 C16.62 27.48 17.51 29.73 18.4 31.98 C19.81 35.54 21.22 39.1 22.64 42.66 C25.64 50.21 28.63 57.76 31.63 65.31 C35.1 74.08 38.58 82.85 42.07 91.62 C43.46 95.13 44.84 98.63 46.23 102.14 C47.09 104.28 47.94 106.43 48.79 108.58 C49.37 110.04 49.37 110.04 49.95 111.52 C51.79 116.13 53.69 120.61 56 125 C56.49 124.69 56.97 124.39 57.47 124.07 C75.87 112.56 94.73 102.04 116 97 C117.23 96.7 117.23 96.7 118.48 96.4 C128.34 94.84 139.31 94.82 147.95 100.22 C153.75 104.6 156.66 110.94 158 118 C160.74 157.92 136.85 197.34 115 229 C113.83 230.75 112.66 232.5 111.5 234.25 C110.67 235.5 109.83 236.75 109 238 C108.34 237.67 107.68 237.34 107 237 C107.41 236.23 107.83 235.45 108.25 234.66 C131.44 193.84 131.44 193.84 133.81 148.63 C131.76 142.73 128.75 138.68 123.25 135.63 C109.85 130.33 93.82 134.61 81.2 140.01 C77.4 141.68 73.62 143.42 69.87 145.22 C67.93 146.03 66.04 146.54 64 147 C64.28 147.66 64.56 148.33 64.85 149.01 C70.79 163.15 76.56 177.33 82.09 191.63 C92.09 217.46 102.45 243.14 112.8 268.83 C115.25 274.92 117.7 281 120.14 287.09 C122.9 293.93 125.65 300.77 128.4 307.6 C128.82 308.63 129.23 309.66 129.66 310.73 C130.42 312.62 131.19 314.52 131.95 316.42 C132.63 318.11 133.31 319.81 133.99 321.5 C134.69 323.24 135.43 324.97 136.18 326.69 C136.56 327.56 136.93 328.43 137.32 329.33 C137.67 330.11 138.01 330.89 138.37 331.69 C139.13 334.46 138.75 336.26 138 339 C135.81 339.5 135.81 339.5 133 339 C128.29 333.34 125.27 325.89 121.94 319.38 C117.79 311.32 113.57 303.31 109.19 295.38 C103.93 285.83 98.93 276.16 93.96 266.47 C89.76 258.29 85.51 250.17 81.06 242.13 C75.63 232.3 70.51 222.33 65.4 212.35 C60.35 202.5 55.19 192.73 49.85 183.03 C40 165.13 40 165.13 40 162 C8.19 183.6 -20.32 208.26 -47.5 235.38 C-48.11 235.99 -48.73 236.6 -49.36 237.23 C-55.8 243.64 -62.12 250.06 -68 257 C-69.45 258.61 -70.91 260.21 -72.37 261.81 C-76.22 266.08 -79.89 270.45 -83.5 274.91 C-85.32 277.16 -87.15 279.39 -89 281.62 C-101.08 296.23 -112 311.06 -120.86 327.86 C-122.85 331.6 -124.93 335.3 -127 339 C-128.67 339.04 -130.33 339.04 -132 339 C-132.33 338.67 -132.66 338.34 -133 338 C-132.59 332 -131.14 327.11 -128.84 321.59 C-128.51 320.78 -128.18 319.96 -127.85 319.12 C-127.12 317.34 -126.39 315.55 -125.66 313.77 C-124.04 309.82 -122.44 305.86 -120.84 301.9 C-119.96 299.73 -119.08 297.57 -118.21 295.4 C-113.2 283.06 -108.3 270.69 -103.4 258.31 C-101.8 254.27 -100.2 250.24 -98.6 246.2 C-96.44 240.78 -94.29 235.35 -92.14 229.93 C-89.15 222.38 -86.16 214.84 -83.17 207.29 C-80.33 200.14 -77.5 192.99 -74.66 185.84 C-66.61 165.54 -58.56 145.24 -50.5 124.94 C-49.45 122.31 -48.41 119.67 -47.36 117.04 C-47.1 116.38 -46.84 115.73 -46.58 115.05 C-42.5 104.78 -38.43 94.52 -34.36 84.25 C-29.14 71.1 -23.93 57.96 -18.71 44.81 C-17 40.51 -15.29 36.21 -13.58 31.91 C-11.88 27.6 -10.17 23.3 -8.45 18.99 C-7.87 17.52 -7.28 16.05 -6.7 14.57 C-5.93 12.63 -5.16 10.68 -4.38 8.73 C-3.96 7.68 -3.55 6.64 -3.12 5.55 C-2 3 -2 3 0 0 Z M2 92 C-6.57 107.34 -14.64 122.92 -22.62 138.57 C-27.97 149.08 -33.41 159.53 -38.92 169.95 C-41.3 174.46 -43.65 178.98 -46 183.5 C-50.05 191.28 -54.12 199.04 -58.21 206.8 C-61.49 213.02 -64.75 219.26 -68 225.5 C-71.85 232.88 -75.7 240.26 -79.56 247.63 C-79.97 248.4 -80.37 249.18 -80.79 249.97 C-82.39 253.02 -83.99 255.99 -85.84 258.9 C-86.22 259.59 -86.61 260.29 -87 261 C-86.67 261.66 -86.34 262.32 -86 263 C-85.31 262.12 -84.62 261.23 -83.91 260.32 C-71.47 244.42 -58.6 228.93 -45 214 C-43.82 212.69 -43.82 212.69 -42.61 211.35 C-36.22 204.32 -29.66 197.5 -22.93 190.8 C-21.3 189.17 -19.68 187.55 -18.05 185.92 C-12.54 180.4 -6.94 175.06 -1 170 C0.54 168.59 2.09 167.17 3.63 165.75 C8.78 161.09 14.21 156.83 19.7 152.58 C22.87 150.13 25.94 147.58 29 145 C28.38 140.48 26.56 136.81 24.46 132.82 C24.11 132.13 23.75 131.44 23.38 130.73 C22.24 128.53 21.09 126.33 19.94 124.13 C19.19 122.69 18.44 121.25 17.7 119.8 C12.87 110.5 7.95 101.24 3 92 C2.67 92 2.34 92 2 92 Z M-88 263 C-87 265 -87 265 -87 265 Z"/></g></svg>
<div><div class="name">work-all</div>{team}</div></div>
<section class="card"><div class="head"><h1>work-all 설치</h1>
<p class="desc">AI 코딩 에이전트(Claude Code 등)를 터미널에서 쓰는 사내 앱입니다.</p></div>
<div class="body">{get}
<h2>설치한 뒤</h2>
<ol>
<li>내려받은 파일을 실행합니다. 관리자 권한은 필요 없습니다.</li>
<li>work-all을 열고 <b>회사 계정(SSO)으로 시작</b>을 누릅니다.</li>
<li>처음 한 번은 내 PC에 Linux(WSL)를 설치하느라 재부팅을 요청할 수 있습니다.</li>
</ol></div></section>
<p class="foot">사내망에서만 열리는 페이지입니다.{ask}</p>
</div></main></body></html>
"""
RELEASE_DIR = Path('/srv/work-all/release')
TEAM_MAX = 60


def site_team(value):
    """The team the landing page names (--team / WA_SITE_TEAM), or '' for none. One line of at most 60 characters."""
    team = (value or '').strip()
    if len(team) > TEAM_MAX or re.search(r'[\x00-\x1f\x7f]', team):
        raise ValueError('team: one line of at most 60 characters')
    return team


def landing_page(get, team=''):
    """The landing page with the download part get; the team under the name and in the footer only when set."""
    name = html.escape(team)
    return (LANDING.replace('{get}', get)
            .replace('{team}', f'<div class="sub">{name}</div>' if team else '')
            .replace('{ask}', f' 문의는 {name}에 해 주세요.' if team else ''))
SITE_SOCKET = Path('/run/work-all-site-sso.sock')
SITE_FIELDS = ('code', 'verifier', 'redirect', 'pubkey')
REPORT_TOKEN_FIELDS = ('code', 'verifier', 'redirect')
MAX_SITE_BODY = 8192
MAX_REPORT = 5 * 1024 * 1024  # a whole report (JSON with the screenshot in base64); larger ones are refused unread
SITE_TIMEOUT = 55  # the helper may take ~50 s (40 s wa-account plus its own 10 s read; a report 50 s after its body)
# A report's token comes in this header, checked (by its shape here, its signature by wa-account) before its body is
# read or forwarded. An address whose reports failed that check REPORT_FAILS times in REPORT_FAIL_SECONDS is refused
# for that long, unread.
REPORT_TOKEN_HEADER = 'X-Report-Token'
REPORT_TOKEN = re.compile(r'v1\.[A-Za-z0-9_-]{16,2048}\.[A-Za-z0-9_-]{43}')
REPORT_FAILS = 5
REPORT_FAIL_SECONDS = 600
NOTOKEN = '신고 권한을 확인하지 못했습니다. 다시 로그인한 뒤 보내세요'
SITE_DOWN = '작업 서버의 로그인 도우미가 응답하지 않습니다. 관리자에게 알려 주세요'
DIGEST = re.compile(r'[0-9a-f]{64}')
BUILD = re.compile(r'[0-9]{14}')
TTL = 600
DOWNLOADS = 3
MANIFESTS = 6  # iOS reads the manifest again before it asks for the IPA, and once more on a retry
EDITION = 'site/edition.json'  # where tools/stage.sh puts an internal build's edition (./site/edition.json in the tar)
MAX_EDITION = 65536


def ios_origin(value):
    """The proxy's https origin for iPhone links (default port: the desktop's parseIosQr takes no other), or None
    when iPhone installs are off."""
    if not value:
        return None
    url = urlsplit(value)
    if (url.scheme != 'https' or not url.hostname or url.port is not None or url.username or url.password
            or url.path not in ('', '/')
            or url.query or url.fragment or not re.fullmatch(r'[A-Za-z0-9.-]{1,253}', url.hostname)):
        raise ValueError('--ios-base must be an https origin')
    return f'https://{url.hostname}'


class Releases:
    def __init__(self, address, apk_dir=APK_DIR, allow=ALLOW, ipa_dir=IPA_DIR, ios_base=None,
                 release_dir=RELEASE_DIR, site_socket=SITE_SOCKET, proxy=None, team=''):
        self.address = address
        self.team = site_team(team)
        self.release_dir = release_dir
        self.site_socket = site_socket
        self.proxy = proxy
        self.apk_dir = apk_dir
        self.allow = allow
        self.ipa_dir = ipa_dir
        self.ios_base = ios_origin(ios_base)
        self.lock = threading.Lock()
        self.tickets = {}
        self.verdicts = {}  # (path, size, mtime, sha256) -> whether the app tarball may be served

    def allowed(self, uid):
        user = pwd.getpwuid(uid).pw_name
        with self.allow.open(encoding='utf-8') as names:
            return any(user == line.split('#', 1)[0].strip() for line in names.read(65536).splitlines())

    def published(self):
        with (self.apk_dir / 'android.json').open('rb') as manifest:
            raw = manifest.read(4097)
        if len(raw) > 4096:
            raise ValueError('large manifest')
        apk = json.loads(raw)
        code, size, digest = apk['code'], apk['size'], apk['sha256']
        if (type(code) is not int or not 0 < code < 2**53 or apk['file'] != f'work-all-{code}.apk'
                or type(size) is not int or not 0 < size <= MAX_APK
                or not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)):
            raise ValueError('invalid manifest')
        return {'code': code, 'file': apk['file'], 'size': size, 'sha256': digest}

    # ios.json as app/tools/publish-ipa.sh writes it (teamName is optional and not served).
    def ios_published(self):
        with (self.ipa_dir / 'ios.json').open('rb') as manifest:
            raw = manifest.read(4097)
        if len(raw) > 4096:
            raise ValueError('large manifest')
        ipa = json.loads(raw)
        build, size, digest = ipa['build'], ipa['size'], ipa['sha256']
        version, bundle = ipa['version'], ipa['bundleId']
        if (type(build) is not int or not 0 < build < 2**53 or ipa['file'] != f'work-all-{build}.ipa'
                or type(size) is not int or not 0 < size <= MAX_IPA
                or not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest)
                or not isinstance(version, str) or not VERSION.fullmatch(version)
                or not isinstance(bundle, str) or len(bundle) > 155 or not BUNDLE.fullmatch(bundle)):
            raise ValueError('invalid manifest')
        # The signer people trust under 설정 > 일반 > VPN 및 기기 관리 (shown in the install steps); optional.
        team = ipa.get('teamName')
        team = team if isinstance(team, str) and 0 < len(team) <= 100 and team.isprintable() else ''
        return {'build': build, 'version': version, 'bundleId': bundle, 'file': ipa['file'], 'size': size,
                'sha256': digest, 'teamName': team}

    @staticmethod
    def _json_file(path):
        with path.open('rb') as manifest:
            raw = manifest.read(4097)
        if len(raw) > 4096:
            raise ValueError('large manifest')
        return json.loads(raw)

    # manifest.json as the release job writes it: {build, file, size, sha256, electron}.
    def app_release(self):
        app = self._json_file(self.release_dir / 'manifest.json')
        build, size, digest = str(app['build']), app['size'], app['sha256']
        if (not BUILD.fullmatch(build) or app['file'] != f'app-{build}.tar.gz'
                or type(size) is not int or not 0 < size < 2**40
                or not isinstance(digest, str) or not DIGEST.fullmatch(digest)):
            raise ValueError('invalid manifest')
        return {'file': app['file'], 'size': size, 'sha256': digest}

    # Builds made before the edition lost the work server carry site/edition.json with `server` and `gate` (the
    # address, host key and a private key). /release is open to anyone on the network, so such a tarball is never
    # served, nor the manifest naming it. A tarball without the member is fine (public builds); one that cannot be
    # read, or an edition that is not a JSON object, is refused too. The verdict is kept per (path, size, mtime,
    # sha256), so a large tarball is read once; send_file still checks the bytes against the manifest's sha256.
    def servable(self, path, app):
        st = path.stat()
        key = (str(path), st.st_size, st.st_mtime_ns, app['sha256'])
        with self.lock:
            if key in self.verdicts:
                return self.verdicts[key]
        ok = not self._leaks(path)
        if not ok:
            print(f'refused {path.name}: its {EDITION} names a work server, or it cannot be read', file=sys.stderr,
                  flush=True)
        with self.lock:
            if len(self.verdicts) >= 16:
                self.verdicts.clear()
            self.verdicts[key] = ok
        return ok

    @staticmethod
    def _leaks(path):
        try:
            with tarfile.open(path, 'r|gz') as tar:
                for member in tar:
                    if posixpath.normpath(member.name).lstrip('/') != EDITION:
                        continue
                    if not member.isfile() or member.size > MAX_EDITION:
                        return True
                    edition = json.loads(tar.extractfile(member).read(MAX_EDITION + 1))
                    if not isinstance(edition, dict) or 'server' in edition or 'gate' in edition:
                        return True
        except (OSError, EOFError, tarfile.TarError, ValueError, UnicodeDecodeError):
            return True
        return False

    # installer/installer.json: {build, file, size, sha256}.
    def installer(self):
        inst = self._json_file(self.release_dir / 'installer' / 'installer.json')
        build, size, digest = str(inst['build']), inst['size'], inst['sha256']
        if (not BUILD.fullmatch(build) or inst['file'] != f'work-all-Setup-{build}.exe'
                or type(size) is not int or not 0 < size < 2**40
                or not isinstance(digest, str) or not DIGEST.fullmatch(digest)):
            raise ValueError('invalid installer manifest')
        return {'file': inst['file'], 'size': size, 'sha256': digest}

    def ticket(self, uid, kind, release, extra):
        with self.lock:
            now = time.time()
            for token, ticket in list(self.tickets.items()):
                if ticket['until'] <= now:
                    del self.tickets[token]
            if len(self.tickets) >= 256:
                return None, None
            token = secrets.token_urlsafe(32)
            until = now + TTL
            self.tickets[token] = {'uid': uid, 'kind': kind, 'release': release, 'until': until,
                                   'left': DOWNLOADS, **extra}
        return token, until

    def issue(self, uid):
        if not self.allowed(uid):
            return {'error': 'denied'}
        apk = self.published()
        token, until = self.ticket(uid, 'android', apk, {})
        if not token:
            return {'error': 'busy'}
        return {**apk, 'url': f'http://{self.address}/android/{token}/{apk["file"]}',
                'token': token, 'until': int(until * 1000), 'left': DOWNLOADS}

    def issue_ios(self, uid):
        if not self.allowed(uid):
            return {'error': 'denied'}
        if not self.ios_base:
            return {'error': 'unavailable'}
        try:
            ipa = self.ios_published()
        except FileNotFoundError:
            return {'error': 'noipa'}
        token, until = self.ticket(uid, 'ios', ipa, {'manifests': MANIFESTS})
        if not token:
            return {'error': 'busy'}
        manifest = f'{self.ios_base}/ios/{token}/manifest.plist'
        return {'version': ipa['version'], 'build': ipa['build'], 'file': ipa['file'], 'size': ipa['size'],
                'sha256': ipa['sha256'], 'teamName': ipa['teamName'], 'token': token, 'manifest': manifest,
                'url': 'itms-services://?action=download-manifest&url=' + quote(manifest, safe=''),
                'until': int(until * 1000), 'left': DOWNLOADS}

    # The itms-services manifest: one item, the IPA of the same ticket on the same https origin.
    def ios_manifest(self, token, ipa):
        url = f'{self.ios_base}/ios/{token}/{ipa["file"]}'
        return ('<?xml version="1.0" encoding="UTF-8"?>\n'
                '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
                '<plist version="1.0"><dict><key>items</key><array><dict>'
                '<key>assets</key><array><dict><key>kind</key><string>software-package</string>'
                f'<key>url</key><string>{escape(url)}</string></dict></array>'
                '<key>metadata</key><dict>'
                f'<key>bundle-identifier</key><string>{escape(ipa["bundleId"])}</string>'
                f'<key>bundle-version</key><string>{escape(ipa["version"])}</string>'
                '<key>kind</key><string>software</string><key>title</key><string>work-all</string>'
                '</dict></dict></array></dict></plist>\n').encode('utf-8')

    def revoke(self, uid, token):
        with self.lock:
            ticket = self.tickets.get(token)
            if ticket and ticket['uid'] == uid:
                del self.tickets[token]

    # The release a link names, counting a download (GET); None when the link is unknown, used up or expired.
    # An iPhone link's manifest has a count of its own, so reading it does not use up the IPA's downloads.
    def redeem(self, token, file, download, kind='android'):
        with self.lock:
            ticket = self.tickets.get(token)
            if not ticket or ticket['kind'] != kind or ticket['until'] <= time.time():
                return None
            manifest = kind == 'ios' and file == 'manifest.plist'
            if not manifest and ticket['release']['file'] != file:
                return None
            if not self.allowed(ticket['uid']):
                return None
            if manifest:
                if ticket['manifests'] <= 0:
                    return None
                if download:
                    ticket['manifests'] -= 1
            elif download:
                ticket['left'] -= 1
                if not ticket['left']:
                    del self.tickets[token]
            return ticket['release']


class Issuer(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(2)
        _, uid, _ = struct.unpack('3i', self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        result = {'error': 'unavailable'}
        try:
            command = self.rfile.readline(64).decode('ascii').strip()
            if command == 'issue':
                result = self.server.releases.issue(uid)
            elif command == 'issue-ios':
                result = self.server.releases.issue_ios(uid)
            elif command.startswith('revoke ') and TOKEN.fullmatch(command[7:]):
                self.server.releases.revoke(uid, command[7:])
                result = {'ok': True}
        except (OSError, ValueError, KeyError, TypeError):
            pass
        self.wfile.write(json.dumps(result).encode('ascii') + b'\n')


class Download(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass  # A download URL contains a capability.

    def do_HEAD(self):
        self.serve(download=False)

    def do_GET(self):
        self.serve(download=True)

    def do_POST(self):
        if SITE_SSO_PATH.fullmatch(self.path):
            self.site_sso()
        elif SITE_REPORT_TOKEN_PATH.fullmatch(self.path):
            self.site_report_token()
        elif SITE_REPORT_PATH.fullmatch(self.path):
            self.site_report()
        else:
            self.send_error(404)

    def reply_json(self, status, value):
        body = json.dumps(value, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.headers_common(body)

    # The body's length from the headers, checked before a byte of it is read: -> length, or None after an answer
    # (400 without a length or JSON type, 413 over `limit`; both close the connection, the body left unread).
    def json_length(self, limit):
        try:
            length = int(self.headers.get('Content-Length', ''))
        except ValueError:
            length = -1
        if length < 0:
            self.close_connection = True
            self.reply_json(400, {'error': '요청이 올바르지 않습니다'})
            return None
        if length > limit:
            self.close_connection = True
            self.reply_json(413, {'error': '요청이 너무 큽니다' if limit == MAX_SITE_BODY else '신고가 너무 큽니다(5MB까지). 스크린샷이나 로그를 빼고 보내세요'})
            return None
        if not self.headers.get('Content-Type', '').lower().startswith('application/json'):
            self.close_connection = True
            self.reply_json(400, {'error': '요청이 올바르지 않습니다'})
            return None
        return length

    def json_body(self):
        length = self.json_length(MAX_SITE_BODY)
        if length is None:
            return None
        try:
            data = json.loads(self.rfile.read(length))
            if not isinstance(data, dict):
                raise ValueError('not an object')
        except (ValueError, OSError):
            self.reply_json(400, {'error': '요청이 올바르지 않습니다'})
            return None
        return data

    # The PC's address: the connecting one, or X-Real-IP when the connection comes from the company proxy.
    def origin(self):
        releases = self.server.releases
        peer = self.client_address[0]
        if releases.proxy and peer == releases.proxy:
            try:
                return str(ipaddress.ip_address(self.headers.get('X-Real-IP', '').strip()))
            except ValueError:
                return peer
        return peer

    # One request to the root helper: its first line `head` and the bytes after it -> its answer, a dict with
    # `ok` or 'error' in it; answered here with 502 (and None returned) when it does not.
    def helper(self, head, ok, extra=b''):
        try:
            with socket.socket(socket.AF_UNIX) as helper:
                helper.settimeout(SITE_TIMEOUT)
                helper.connect(str(self.server.releases.site_socket))
                try:
                    helper.sendall(json.dumps(head).encode('utf-8') + b'\n' + extra)
                except (BrokenPipeError, ConnectionResetError):
                    pass   # it answered from the first line (a bad token, busy) without reading the rest
                with helper.makefile('rb') as answer:
                    result = json.loads(answer.readline(65536))
            if not isinstance(result, dict) or not (ok in result or 'error' in result):
                raise ValueError('bad answer')
        except (OSError, ValueError):
            self.reply_json(502, {'error': SITE_DOWN})
            return None
        return result

    def site_sso(self):
        data = self.json_body()
        if data is None:
            return
        line = {name: data.get(name) for name in SITE_FIELDS}
        line['from'] = self.origin()
        result = self.helper(line, 'route')
        if result is not None:
            self.reply_json(200 if 'route' in result else 400, result)

    def site_report_token(self):
        data = self.json_body()
        if data is None:
            return
        line = {'op': 'report-token', **{name: data.get(name) for name in REPORT_TOKEN_FIELDS}, 'from': self.origin()}
        result = self.helper(line, 'reportToken')
        if result is not None:
            self.reply_json(200 if 'reportToken' in result else 400, result)

    # The report as it came (the helper and wa-account check it), its size and token known before it is read.
    def site_report(self):
        src = self.origin()
        fails = self.server.report_fails
        if fails.blocked(src):
            self.close_connection = True
            self.reply_json(429, {'error': '신고 권한 확인에 여러 번 실패했습니다. 10분 뒤 다시 보내세요'})
            return
        token = self.headers.get(REPORT_TOKEN_HEADER, '').strip()
        if not REPORT_TOKEN.fullmatch(token):
            fails.add(src)
            self.close_connection = True
            self.reply_json(400, {'error': NOTOKEN, 'code': 'token'})
            return
        length = self.json_length(MAX_REPORT)
        if length is None:
            return
        try:
            body = self.rfile.read(length)
        except OSError:
            self.close_connection = True
            return
        if len(body) != length:
            self.close_connection = True
            self.reply_json(400, {'error': '요청이 올바르지 않습니다'})
            return
        result = self.helper({'op': 'report', 'from': src, 'token': token, 'length': length}, 'id', body)
        if result is not None and result.get('code') == 'token':
            fails.add(src)
        if result is not None:
            self.reply_json(200 if 'id' in result else 400, result)

    def send_file(self, path, release, content, download, disposition=None):
        try:
            with path.open('rb') as file:
                digest = hashlib.sha256()
                for chunk in iter(lambda: file.read(1024 * 1024), b''):
                    digest.update(chunk)
                if os.fstat(file.fileno()).st_size != release['size'] or digest.hexdigest() != release['sha256']:
                    self.send_error(503)
                    return
                self.send_response(200)
                self.send_header('Content-Type', content)
                if disposition:
                    self.send_header('Content-Disposition', f'attachment; filename="{disposition}"')
                self.send_header('Content-Length', str(release['size']))
                self.headers_common()
                if download:
                    file.seek(0)
                    shutil.copyfileobj(file, self.wfile)
        except FileNotFoundError:
            self.send_error(404)
        except OSError:
            self.close_connection = True

    def serve_site(self, download):
        releases = self.server.releases
        try:
            if INSTALLER_PATH.fullmatch(self.path):
                inst = releases.installer()
                self.send_file(releases.release_dir / 'installer' / inst['file'], inst,
                               'application/octet-stream', download, 'work-all-Setup.exe')
                return
            name = RELEASE_PATH.fullmatch(self.path).group(1)
            app = releases.app_release()
            if name not in ('manifest.json', 'manifest.json.sig', app['file']):
                self.send_error(404)
            elif not releases.servable(releases.release_dir / app['file'], app):
                self.send_error(404)
            elif name in ('manifest.json', 'manifest.json.sig'):
                meta = self.manifest_meta(releases, name)
                if meta is None:
                    self.send_error(404)
                else:
                    self.send_file(releases.release_dir / name, meta,
                                   'application/json' if name == 'manifest.json' else 'text/plain; charset=utf-8', download)
            elif name == app['file']:
                self.send_file(releases.release_dir / name, app, 'application/gzip', download)
        except (OSError, ValueError, KeyError, TypeError):
            self.send_error(404)

    # The site's front page: what work-all is, the installer link and what happens after installing. No script,
    # no outside resources; the build and size come from installer.json (checked by Releases.installer).
    def landing(self):
        try:
            inst = self.server.releases.installer()
        except (OSError, ValueError, KeyError, TypeError):
            inst = None
        if inst:
            build = html.escape(inst['file'][len('work-all-Setup-'):-len('.exe')])
            size = f"{inst['size'] / 1048576:.0f} MB"
            get = (f'<a class="get" href="/download/work-all-Setup.exe">Windows용 내려받기</a>'
                   f'<p class="meta">Windows 10/11 64비트 · 빌드 {build} · {size}</p>')
        else:
            get = '<p class="none" role="status">아직 설치 파일이 없습니다. 잠시 뒤에 다시 열어 주세요.</p>'
        body = landing_page(get, self.server.releases.team).encode('utf-8')
        self.send_response(200)
        self.send_header('Content-Type', 'text/html; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; "
                                                    "form-action 'none'; frame-ancestors 'none'")
        self.headers_common(body)

    # The size and digest send_file checks the file against; None for a signature file larger than MAX_SIG.
    @staticmethod
    def manifest_meta(releases, name='manifest.json'):
        raw = (releases.release_dir / name).read_bytes()
        if name == 'manifest.json.sig' and len(raw) > MAX_SIG:
            return None
        return {'size': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}

    def serve(self, download):
        releases = self.server.releases
        if self.path == '/':
            self.landing()
            return
        if INSTALLER_PATH.fullmatch(self.path) or RELEASE_PATH.fullmatch(self.path):
            self.serve_site(download)
            return
        android, ios = APK_PATH.fullmatch(self.path), IOS_PATH.fullmatch(self.path)
        if android:
            kind, (token, name), folder = 'android', android.groups(), releases.apk_dir
            content = 'application/vnd.android.package-archive'
        elif ios and releases.ios_base:
            kind, (token, name), folder = 'ios', ios.groups(), releases.ipa_dir
            content = 'application/octet-stream'
        else:
            self.send_error(404)
            return
        try:
            release = releases.redeem(token, name, download=download, kind=kind)
        except (OSError, KeyError):
            release = None
        if not release:
            self.send_error(404)
            return
        if name == 'manifest.plist':
            body = releases.ios_manifest(token, release)
            self.send_response(200)
            self.send_header('Content-Type', 'application/xml')
            self.send_header('Content-Length', str(len(body)))
            self.headers_common()
            if download:
                self.wfile.write(body)
            return
        try:
            with (folder / release['file']).open('rb') as file:
                digest = hashlib.sha256()
                for chunk in iter(lambda: file.read(1024 * 1024), b''):
                    digest.update(chunk)
                if os.fstat(file.fileno()).st_size != release['size'] or digest.hexdigest() != release['sha256']:
                    self.send_error(503)
                    return
                self.send_response(200)
                self.send_header('Content-Type', content)
                self.send_header('Content-Disposition', f'attachment; filename="{release["file"]}"')
                self.send_header('Content-Length', str(release['size']))
                self.headers_common()
                if download:
                    file.seek(0)
                    shutil.copyfileobj(file, self.wfile)
        except FileNotFoundError:
            self.send_error(404)
        except OSError:
            self.close_connection = True

    def headers_common(self, body=None):
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        if body is not None and self.command != 'HEAD':
            self.wfile.write(body)


# Failed report token checks per address, within the last REPORT_FAIL_SECONDS (at most 4096 addresses kept).
class Fails:
    def __init__(self):
        self.lock = threading.Lock()
        self.seen = {}

    def _recent(self, src, now):
        return [t for t in self.seen.get(src, []) if now - t < REPORT_FAIL_SECONDS]

    def blocked(self, src):
        with self.lock:
            return len(self._recent(src, time.monotonic())) >= REPORT_FAILS

    def add(self, src):
        with self.lock:
            now = time.monotonic()
            self.seen[src] = (self._recent(src, now) + [now])[-REPORT_FAILS:]
            if len(self.seen) > 4096:
                for k in [k for k in self.seen if not self._recent(k, now)] or [next(iter(self.seen))]:
                    del self.seen[k]


class HttpServer(http.server.ThreadingHTTPServer):
    def __init__(self, *args, **kwargs):
        self.slots = threading.BoundedSemaphore(16)
        self.report_fails = Fails()
        super().__init__(*args, **kwargs)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            request.settimeout(10)
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def request(command, path=SOCKET):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(5)
        connection.connect(str(path))
        connection.sendall(command.encode('ascii') + b'\n')
        with connection.makefile('rb') as answer:
            return json.loads(answer.readline(4097))


def serve(bind, port, ios_base=None, release_dir=RELEASE_DIR, site_socket=SITE_SOCKET, proxy=None, team=''):
    if not ipaddress.IPv4Address(bind).is_private or bind == '0.0.0.0':
        raise ValueError('bind a private IPv4 address explicitly')
    if proxy:
        proxy = str(ipaddress.ip_address(proxy))
    ios_base = ios_origin(ios_base)  # before listening: a bad setting fails the start
    team = site_team(team)
    with HttpServer((bind, port), Download) as http:
        SOCKET.unlink(missing_ok=True)  # systemd owns this service's runtime directory
        with socketserver.UnixStreamServer(str(SOCKET), Issuer) as issuer:
            http.releases = issuer.releases = Releases(f'{bind}:{http.server_port}', ios_base=ios_base,
                                                 release_dir=Path(release_dir), site_socket=Path(site_socket),
                                                 proxy=proxy, team=team)
            SOCKET.chmod(0o666)  # authorization uses Linux peer credentials, not data from the client
            threading.Thread(target=issuer.serve_forever, daemon=True).start()
            http.serve_forever()


def main():
    p = argparse.ArgumentParser()
    commands = p.add_subparsers(dest='command', required=True)
    web = commands.add_parser('serve')
    web.add_argument('--bind', required=True)
    web.add_argument('--port', type=int, default=47863)
    # The company proxy's https origin that forwards to this service (iPhone links); none: iPhone installs off.
    web.add_argument('--ios-base', default=os.environ.get('WA_IOS_BASE') or None)
    web.add_argument('--release-dir', default=str(RELEASE_DIR))
    web.add_argument('--site-socket', default=str(SITE_SOCKET))
    # The company proxy's address: only requests from it may name the client in X-Real-IP; none by default.
    web.add_argument('--proxy', default=os.environ.get('WA_SITE_PROXY') or None)
    # The team the landing page names as the one to ask (one line); none: a page without a team name.
    web.add_argument('--team', default=os.environ.get('WA_SITE_TEAM') or '')
    commands.add_parser('issue')
    commands.add_parser('issue-ios')
    cancel = commands.add_parser('revoke')
    cancel.add_argument('token')
    args = p.parse_args()
    if args.command == 'serve':
        serve(args.bind, args.port, args.ios_base, args.release_dir, args.site_socket, args.proxy, args.team)
        return
    try:
        command = args.command
        if command == 'revoke':
            if not TOKEN.fullmatch(args.token):
                p.error('invalid token')
            command += ' ' + args.token
        result = request(command)
    except (OSError, ValueError):
        result = {'error': 'unavailable'}
    print(('WA_IOS_QR=' if args.command == 'issue-ios' else 'WA_ANDROID_QR=') + json.dumps(result))


if __name__ == '__main__':
    main()
