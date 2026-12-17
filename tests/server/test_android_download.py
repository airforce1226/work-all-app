import hashlib
import contextlib
import http.client
import importlib.util
import io
import json
import os
import plistlib
from pathlib import Path
import pwd
import socketserver
import tarfile
import tempfile
import threading
import unittest
from urllib.parse import quote, urlsplit


spec = importlib.util.spec_from_file_location('android_download', Path(__file__).resolve().parents[2] / 'server/android-download.py')
download = importlib.util.module_from_spec(spec)
spec.loader.exec_module(download)


class DownloadTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.allow = self.root / 'phone-users'
        self.apk = self.root / 'work-all-77.apk'
        self.apk.write_bytes(b'signed test apk')
        (self.root / 'android.json').write_text(json.dumps({
            'code': 77, 'file': self.apk.name, 'size': self.apk.stat().st_size,
            'sha256': hashlib.sha256(self.apk.read_bytes()).hexdigest(),
        }))
        self.ipa_dir = self.root / 'ios'
        self.ipa_dir.mkdir()
        self.ipa = self.ipa_dir / 'work-all-32.ipa'
        self.ipa.write_bytes(b'signed test ipa')
        (self.ipa_dir / 'ios.json').write_text(json.dumps({
            'version': '0.1.32', 'build': 32, 'bundleId': 'kr.workall.app', 'file': self.ipa.name,
            'size': self.ipa.stat().st_size, 'sha256': hashlib.sha256(self.ipa.read_bytes()).hexdigest(),
            'sha': 'abc', 'teamName': 'Test & Co',
        }))
        self.http = download.HttpServer(('127.0.0.1', 0), download.Download)
        self.issuer = socketserver.UnixStreamServer(str(self.root / 'issue.sock'), download.Issuer)
        self.http.releases = self.issuer.releases = download.Releases(
            f'127.0.0.1:{self.http.server_port}', self.root, self.allow, self.ipa_dir, 'https://workall.example.kr',
        )
        for server in (self.http, self.issuer):
            threading.Thread(target=server.serve_forever, daemon=True).start()
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)

    def issue(self):
        return download.request('issue', self.root / 'issue.sock')

    def permit(self):
        self.allow.write_text(pwd.getpwuid(os.getuid()).pw_name + ' # allowed\n')

    def get(self, path, method='GET'):
        conn = http.client.HTTPConnection('127.0.0.1', self.http.server_port, timeout=3)
        try:
            conn.request(method, path)
            response = conn.getresponse()
            return response.status, response.read()
        finally:
            conn.close()

    def test_peer_allowlist_and_three_downloads(self):
        self.allow.write_text('# none\n')
        self.assertEqual(self.issue(), {'error': 'denied'})
        self.permit()
        issued = self.issue()
        path = urlsplit(issued['url']).path
        self.assertEqual(self.get('/android/work-all-77.apk')[0], 404)
        self.assertEqual(self.get(path.replace('77.apk', '76.apk'))[0], 404)
        self.assertEqual(self.get(path, 'HEAD'), (200, b''))
        for _ in range(3):
            self.assertEqual(self.get(path), (200, self.apk.read_bytes()))
        self.assertEqual(self.get(path)[0], 404)

    def test_revoke_and_verify_download_bytes(self):
        self.permit()
        issued = self.issue()
        download.request('revoke ' + issued['token'], self.root / 'issue.sock')
        self.assertEqual(self.get(urlsplit(issued['url']).path)[0], 404)
        issued = self.issue()
        self.apk.write_bytes(b'x' * self.apk.stat().st_size)
        self.assertEqual(self.get(urlsplit(issued['url']).path)[0], 503)

    def test_ios_link_manifest_and_ipa(self):
        self.allow.write_text('# none\n')
        self.assertEqual(download.request('issue-ios', self.root / 'issue.sock'), {'error': 'denied'})
        self.permit()
        issued = download.request('issue-ios', self.root / 'issue.sock')
        token = issued['token']
        self.assertEqual(issued['manifest'], f'https://workall.example.kr/ios/{token}/manifest.plist')
        self.assertEqual(issued['url'], 'itms-services://?action=download-manifest&url='
                         + quote(issued['manifest'], safe=''))
        self.assertEqual((issued['version'], issued['build'], issued['left'], issued['teamName']),
                         ('0.1.32', 32, 3, 'Test & Co'))
        # An Android path never serves an iPhone ticket, and the reverse.
        self.assertEqual(self.get(f'/android/{token}/work-all-32.apk')[0], 404)
        android = self.issue()
        self.assertEqual(self.get(f'/ios/{android["token"]}/manifest.plist')[0], 404)
        status, body = self.get(f'/ios/{token}/manifest.plist')
        self.assertEqual(status, 200)
        plist = plistlib.loads(body)
        item = plist['items'][0]
        self.assertEqual(item['assets'][0], {'kind': 'software-package',
                                             'url': f'https://workall.example.kr/ios/{token}/work-all-32.ipa'})
        self.assertEqual(item['metadata']['bundle-identifier'], 'kr.workall.app')
        self.assertEqual(item['metadata']['bundle-version'], '0.1.32')
        self.assertEqual(self.get(f'/ios/{token}/work-all-31.ipa')[0], 404)
        for _ in range(3):
            self.assertEqual(self.get(f'/ios/{token}/work-all-32.ipa'), (200, self.ipa.read_bytes()))
        self.assertEqual(self.get(f'/ios/{token}/work-all-32.ipa')[0], 404)

    def test_ios_manifest_reads_are_bounded_and_revocable(self):
        self.permit()
        issued = download.request('issue-ios', self.root / 'issue.sock')
        path = f'/ios/{issued["token"]}/manifest.plist'
        self.assertEqual(self.get(path, 'HEAD')[0], 200)
        for _ in range(download.MANIFESTS):
            self.assertEqual(self.get(path)[0], 200)
        self.assertEqual(self.get(path)[0], 404)
        self.assertEqual(self.get(f'/ios/{issued["token"]}/work-all-32.ipa')[0], 200)
        issued = download.request('issue-ios', self.root / 'issue.sock')
        download.request('revoke ' + issued['token'], self.root / 'issue.sock')
        self.assertEqual(self.get(f'/ios/{issued["token"]}/manifest.plist')[0], 404)

    def test_ios_off_without_base_or_ipa(self):
        self.permit()
        self.http.releases.ios_base = None
        self.assertEqual(download.request('issue-ios', self.root / 'issue.sock'), {'error': 'unavailable'})
        self.http.releases.ios_base = 'https://workall.example.kr'
        (self.ipa_dir / 'ios.json').unlink()
        self.assertEqual(download.request('issue-ios', self.root / 'issue.sock'), {'error': 'noipa'})

    def test_ios_origin(self):
        self.assertIsNone(download.ios_origin(''))
        self.assertEqual(download.ios_origin('https://workall.example.kr/'), 'https://workall.example.kr')
        for bad in ('http://workall.example.kr', 'https://workall.example.kr/x', 'https://u@h.kr', 'https://h.kr?a',
                    'https://h.kr:8443', 'https://h.kr:99999'):
            with self.assertRaises(ValueError):
                download.ios_origin(bad)


class SiteTest(unittest.TestCase):
    """POST /site/sso, /release/* and /download/work-all-Setup.exe, with a fake helper socket."""
    BODY = {'code': 'c', 'verifier': 'v', 'redirect': 'r', 'pubkey': 'k'}

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.release = self.root / 'release'
        (self.release / 'installer').mkdir(parents=True)
        self.tar = self.release / 'app-20261215120000.tar.gz'
        self.pack(self.tar, {'./site/edition.json': {'edition': 'internal', 'sso': {}, 'siteOrigin': 'https://example.test'}})
        self.old = self.release / 'app-20261201120000.tar.gz'
        self.pack(self.old, {})
        self.write_manifest(self.tar)
        self.exe = self.release / 'installer' / 'work-all-Setup-20261215120000.exe'
        self.exe.write_bytes(b'MZ installer')
        (self.release / 'installer' / 'installer.json').write_text(json.dumps({
            'build': '20261215120000', 'file': self.exe.name, 'size': self.exe.stat().st_size,
            'sha256': hashlib.sha256(self.exe.read_bytes()).hexdigest()}))
        self.sock = self.root / 'site.sock'
        self.seen = []
        self.answer = {'route': 'local'}
        outer = self

        class Helper(socketserver.StreamRequestHandler):
            def handle(self):
                outer.seen.append(json.loads(self.rfile.readline(65536)))
                self.wfile.write(json.dumps(outer.answer).encode() + b'\n')

        self.helper = socketserver.UnixStreamServer(str(self.sock), Helper)
        self.start(self.helper)
        self.proxy = None
        self.up()

    @staticmethod
    def pack(path, files):
        with tarfile.open(path, 'w:gz') as tar:
            for name, value in {'./package.json': {'name': 'work-all'}, **files}.items():
                raw = value if isinstance(value, bytes) else json.dumps(value).encode()
                info = tarfile.TarInfo(name)
                info.size = len(raw)
                tar.addfile(info, io.BytesIO(raw))

    def start(self, server):
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def up(self):
        self.http = download.HttpServer(('127.0.0.1', 0), download.Download)
        self.http.releases = download.Releases('127.0.0.1:1', self.root, self.root / 'u', self.root,
                                               release_dir=self.release, site_socket=self.sock, proxy=self.proxy)
        self.start(self.http)

    def write_manifest(self, tar):
        (self.release / 'manifest.json').write_text(json.dumps({
            'build': tar.name[4:18], 'file': tar.name, 'size': tar.stat().st_size,
            'sha256': hashlib.sha256(tar.read_bytes()).hexdigest(), 'electron': '1'}))

    def call(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.http.server_port, timeout=3)
        try:
            conn.request(method, path, body, headers or {})
            response = conn.getresponse()
            return response.status, response.read(), response
        finally:
            conn.close()

    def sso(self, body=None, headers=None):
        raw = body if isinstance(body, bytes) else json.dumps(self.BODY if body is None else body).encode()
        return self.call('POST', '/site/sso', raw, {'Content-Type': 'application/json', **(headers or {})})

    def test_sso_forwards_four_fields_and_connecting_address(self):
        status, body, _ = self.sso({**self.BODY, 'route': 'server', 'mobile': 1, 'from': '9.9.9.9', 'x': 1},
                                   {'X-Real-IP': '203.0.113.9'})
        self.assertEqual((status, json.loads(body)), (200, {'route': 'local'}))
        self.assertEqual(self.seen, [{**self.BODY, 'from': '127.0.0.1'}])

    def test_sso_trusts_x_real_ip_only_from_the_proxy(self):
        self.proxy = '127.0.0.1'
        self.up()
        self.sso(headers={'X-Real-IP': '203.0.113.9'})
        self.sso(headers={'X-Real-IP': 'not an ip'})
        self.assertEqual([m['from'] for m in self.seen], ['203.0.113.9', '127.0.0.1'])

    def test_sso_error_and_limits(self):
        self.answer = {'error': '잠시 후 다시 시도해 주세요'}
        status, body, _ = self.sso()
        self.assertEqual((status, json.loads(body)), (400, self.answer))
        self.assertEqual(self.sso(b'x' * 8193)[0], 413)
        self.assertEqual(self.sso(b'not json')[0], 400)
        self.assertEqual(self.sso(b'[1]')[0], 400)
        self.assertEqual(self.sso(b'{"a":' + b'1' * 9000 + b'}')[0], 413)

    def test_sso_without_helper_is_502(self):
        self.sock.unlink()
        status, body, _ = self.sso()
        self.assertEqual(status, 502)
        self.assertIn('error', json.loads(body))

    def test_release_files(self):
        status, body, _ = self.call('GET', '/release/manifest.json')
        self.assertEqual((status, json.loads(body)['file']), (200, self.tar.name))
        self.assertEqual(self.call('GET', f'/release/{self.tar.name}')[:2], (200, self.tar.read_bytes()))
        self.assertEqual(self.call('HEAD', f'/release/{self.tar.name}')[:2], (200, b''))
        self.assertEqual(self.call('GET', f'/release/{self.old.name}')[0], 404)
        self.assertEqual(self.call('GET', '/release/../release/manifest.json')[0], 404)
        self.assertEqual(self.call('GET', '/release/app-../../x.tar.gz')[0], 404)
        self.tar.write_bytes(self.tar.read_bytes() + b'x')
        self.assertEqual(self.call('GET', f'/release/{self.tar.name}')[0], 503)

    def test_release_signature_is_served_like_the_manifest(self):
        self.assertEqual(self.call('GET', '/release/manifest.json.sig')[0], 404)  # not published yet
        sig = self.release / 'manifest.json.sig'
        sig.write_text('c2ln' * 21 + 'c2k=\n')
        status, body, response = self.call('GET', '/release/manifest.json.sig')
        self.assertEqual((status, body), (200, sig.read_bytes()))
        self.assertEqual(response.getheader('Content-Type'), 'text/plain; charset=utf-8')
        self.assertEqual(self.call('HEAD', '/release/manifest.json.sig')[:2], (200, b''))
        self.assertEqual(self.call('GET', '/release/manifest.json.sig.tmp')[0], 404)
        self.assertEqual(self.call('GET', '/release/.manifest.json.sig.tmp')[0], 404)
        sig.write_bytes(b'x' * 1025)
        self.assertEqual(self.call('GET', '/release/manifest.json.sig')[0], 404, 'larger than any signature')
        sig.write_text('c2ln\n')
        bad = self.release / 'app-20261215130000.tar.gz'
        self.pack(bad, {'./site/edition.json': {'edition': 'internal', 'server': {'host': '192.0.2.10'}}})
        self.write_manifest(bad)
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.call('GET', '/release/manifest.json.sig')[0], 404, 'not served beside a refused tarball')

    def test_release_without_edition_is_served(self):
        self.write_manifest(self.old)
        self.assertEqual(self.call('GET', '/release/manifest.json')[0], 200)
        self.assertEqual(self.call('GET', f'/release/{self.old.name}')[:2], (200, self.old.read_bytes()))

    def test_release_naming_a_work_server_is_refused(self):
        secret = '192.0.2.10'
        key = 'PRIVATE-KEY-VALUE'
        for edition in ({'edition': 'internal', 'server': {'host': secret, 'user': 'wa'}},
                        {'edition': 'internal', 'gate': {'key': key, 'user': 'wa-gate'}},
                        b'{"server": "' + secret.encode() + b'",',  # unparsable edition
                        b'[1]'):
            with self.subTest(edition=edition):
                bad = self.release / 'app-20261215130000.tar.gz'
                self.pack(bad, {'./site/edition.json': edition})
                self.write_manifest(bad)
                log = io.StringIO()
                with contextlib.redirect_stderr(log):
                    self.assertEqual(self.call('GET', '/release/manifest.json')[0], 404)
                    self.assertEqual(self.call('GET', f'/release/{bad.name}')[0], 404)
                    self.assertEqual(self.call('HEAD', f'/release/{bad.name}')[0], 404)
                text = log.getvalue()
                self.assertIn(bad.name, text)
                self.assertEqual(text.count('refused'), 1)  # read once, then cached
                self.assertNotIn(secret, text)
                self.assertNotIn(key, text)
        self.write_manifest(self.tar)
        self.assertEqual(self.call('GET', '/release/manifest.json')[0], 200)

    def test_edition_found_under_any_spelling_of_its_path(self):
        bad = self.root / 'x.tar.gz'
        for name in ('site/edition.json', './site/edition.json', 'site/./edition.json', '/site/edition.json'):
            with self.subTest(name=name):
                self.pack(bad, {name: {'edition': 'internal', 'gate': {'user': 'wa-gate'}}})
                self.assertTrue(download.Releases._leaks(bad))
        self.pack(bad, {'./other/edition.json': {'server': {}}})
        self.assertFalse(download.Releases._leaks(bad))

    def test_unreadable_tarball_is_refused(self):
        self.tar.write_bytes(b'not a tarball')
        self.write_manifest(self.tar)
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(self.call('GET', '/release/manifest.json')[0], 404)
            self.assertEqual(self.call('GET', f'/release/{self.tar.name}')[0], 404)

    def test_installer(self):
        status, body, response = self.call('GET', '/download/work-all-Setup.exe')
        self.assertEqual((status, body), (200, b'MZ installer'))
        self.assertEqual(response.getheader('Content-Disposition'), 'attachment; filename="work-all-Setup.exe"')
        self.assertEqual(self.call('HEAD', '/download/work-all-Setup.exe')[:2], (200, b''))
        (self.release / 'installer' / 'installer.json').unlink()
        self.assertEqual(self.call('GET', '/download/work-all-Setup.exe')[0], 404)


    def test_landing_page(self):
        status, body, response = self.call('GET', '/')
        page = body.decode('utf-8')
        self.assertEqual(status, 200)
        self.assertEqual(response.getheader('Content-Type'), 'text/html; charset=utf-8')
        self.assertIn("default-src 'none'", response.getheader('Content-Security-Policy'))
        self.assertIn('href="/download/work-all-Setup.exe"', page)
        self.assertIn('20261215120000', page)
        self.assertIn('회사 계정(SSO)으로 시작', page)
        self.assertNotIn('<script', page)
        self.assertEqual(self.call('HEAD', '/')[:2], (200, b''))
        self.assertEqual(self.call('GET', '/index.html')[0], 404)
        (self.release / 'installer' / 'installer.json').unlink()
        status, body, _ = self.call('GET', '/')
        self.assertEqual(status, 200)
        self.assertNotIn('href="/download/work-all-Setup.exe"', body.decode('utf-8'))
        self.assertIn('아직 설치 파일이 없습니다', body.decode('utf-8'))

    def test_landing_page_team(self):
        page = self.call('GET', '/')[1].decode('utf-8')
        self.assertNotIn('class="sub"', page, 'no team set: no team name')
        self.assertIn('사내망에서만 열리는 페이지입니다.</p>', page)
        self.assertNotIn('{team}', page)
        self.assertNotIn('{ask}', page)
        self.http.releases.team = download.site_team(' 예시<팀> ')
        page = self.call('GET', '/')[1].decode('utf-8')
        self.assertIn('<div class="sub">예시&lt;팀&gt;</div>', page)
        self.assertIn('문의는 예시&lt;팀&gt;에 해 주세요.', page)
        for bad in ('x' * 61, 'a\nb', 'a\x7fb'):
            with self.assertRaises(ValueError):
                download.site_team(bad)
        self.assertEqual(download.site_team(None), '')


if __name__ == '__main__':
    unittest.main()
