"""오류 신고 on the site's two server parts: the root helper (server/wa-site-sso) with its report-token and report ops,
and the download service's POST /site/report-token and /site/report (server/android-download.py), each against a
stand-in for the part behind it. wa-account's own report verbs are tested in app/test/report-gate.test.js."""
import http.client
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import socket
import socketserver
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    loader.exec_module(module)
    return module


site = load('work_all_site_sso_report', ROOT / 'server' / 'wa-site-sso')
_src = (ROOT / 'server' / 'wa-account').read_text()
SCRUB = {'re': __import__('re')}
exec(_src[_src.index('# --- scrub begin'):_src.index('# --- scrub end')], SCRUB)
# The token's own functions, taken whole from wa-account (it is a script, not a module).
ACC = {k: __import__(k) for k in ('base64', 'hashlib', 'hmac', 'json', 're')}
_lines = _src.splitlines()
for _name in ('SUB_RE = ', 'def number', 'LEEWAY = ', 'def full', 'REPORT_TOKEN_RE = ', 'REPORT_TOKEN_DAYS = ', 'def b64u', 'def unb64u',
              'def report_sign', 'def clean_name', 'def token_username', 'def report_issue', 'def report_verify'):
    _i = next(n for n, l in enumerate(_lines) if l.startswith(_name))
    _j = _i + 1
    while _j < len(_lines) and (_lines[_j].startswith((' ', '\t'))): _j += 1
    exec('\n'.join(_lines[_i:_j]), ACC)
download = load('work_all_download_report', ROOT / 'server' / 'android-download.py')

TOKEN = 'v1.' + 'a' * 40 + '.' + 'b' * 43
LOGIN = {'code': 'abcdefgh1234', 'verifier': 'v' * 43, 'redirect': 'http://127.0.0.1:41234/callback', 'from': '192.0.2.60'}
KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A' * 43
HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'B' * 43

# Stands in for wa-account: keeps its arguments and stdin (raw bytes) and answers as told in a spec file.
FAKE = r'''
import json, sys
spec = json.load(open(sys.argv[1]))
data = sys.stdin.buffer.read()
with open(spec['seen'], 'w') as f:
    json.dump({'argv': sys.argv[2:], 'stdin': data.decode('utf-8', 'replace')}, f)
sys.stdout.write(spec.get('stdout', ''))
sys.stderr.write(spec.get('stderr', ''))
sys.exit(spec.get('exit', 0))
'''


class HelperTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.fake = self.dir / 'fake.py'
        self.fake.write_text(FAKE)
        self.spec = self.dir / 'spec.json'
        self.seen = self.dir / 'seen.json'
        self.site_path = self.dir / 'site.json'
        self.site_path.write_text(json.dumps({'host': '192.0.2.10', 'port': 22}))
        self.hostkey = self.dir / 'host.pub'
        self.hostkey.write_text(HOST_KEY + '\n')
        for f in (self.site_path, self.hostkey):
            f.chmod(0o644)   # the helper refuses settings others may change
        quiet = patch.object(site, 'note')
        quiet.start()
        self.addCleanup(quiet.stop)

    def answer(self, spec):
        self.spec.write_text(json.dumps({'seen': str(self.seen), **spec}))

    def cmd(self):
        return [sys.executable, '-I', str(self.fake), str(self.spec), 'site-sso']

    def handle(self, head, body=None):
        return site.handle(json.dumps(head).encode(), self.cmd(), self.site_path, self.hostkey, body)

    def seen_call(self):
        return json.loads(self.seen.read_text())

    def test_sso_answers_pass_a_well_formed_report_token_on(self):
        self.answer({'stdout': json.dumps({'route': 'local', 'reportToken': TOKEN}) + '\n'})
        self.assertEqual(self.handle({**LOGIN, 'pubkey': KEY}), {'route': 'local', 'reportToken': TOKEN})
        self.answer({'stdout': json.dumps({'route': 'server', 'user': 'kim', 'existing': True, 'reportToken': TOKEN}) + '\n'})
        self.assertEqual(self.handle({**LOGIN, 'pubkey': KEY})['reportToken'], TOKEN)
        self.answer({'stdout': json.dumps({'route': 'server', 'user': 'kim', 'name': 'n', 'created': True, 'reportToken': TOKEN}) + '\n'})
        self.assertEqual(self.handle({**LOGIN, 'pubkey': KEY})['reportToken'], TOKEN)
        for bad in ('v1.short.x', TOKEN + '\n', 42):
            self.answer({'stdout': json.dumps({'route': 'local', 'reportToken': bad}) + '\n'})
            self.assertEqual(self.handle({**LOGIN, 'pubkey': KEY}), {'route': 'local'})

    def test_report_token_runs_its_own_verb_with_four_fields(self):
        self.answer({'stdout': 'DRY: noise\n' + json.dumps({'reportToken': TOKEN, 'username': 'kim@example.test', 'name': '김'}) + '\n'})
        r = self.handle({'op': 'report-token', **LOGIN, 'pubkey': KEY, 'route': 'server'})
        self.assertEqual(r, {'reportToken': TOKEN, 'username': 'kim@example.test', 'name': '김'})
        seen = self.seen_call()
        self.assertEqual(seen['argv'], ['report-token'])
        self.assertEqual(json.loads(seen['stdin']), LOGIN)
        # A code that does not look like one never reaches wa-account; an answer without a token is an error.
        self.seen.unlink()
        self.assertIn('error', self.handle({'op': 'report-token', **LOGIN, 'code': 'x'}))
        self.assertFalse(self.seen.exists())
        self.answer({'stdout': '{"route":"local"}\n'})
        self.assertIn('error', self.handle({'op': 'report-token', **LOGIN}))
        self.assertEqual(self.handle({'op': 'nothing'}), {'error': '알 수 없는 요청입니다'})

    def test_report_passes_address_and_body_and_the_token_code(self):
        body = b'{"token":"t","text":"\xec\x95\x88\xeb\x85\x95"}'
        self.answer({'stdout': '{"id": "R-20261216-a1b2c3"}\n'})
        r = self.handle({'op': 'report', 'from': '192.0.2.61', 'token': TOKEN, 'length': len(body)}, body)
        self.assertEqual(r, {'id': 'R-20261216-a1b2c3'})
        seen = self.seen_call()
        self.assertEqual(seen['argv'], ['report'])
        self.assertEqual(seen['stdin'].encode(), b'192.0.2.61\n' + TOKEN.encode() + b'\n' + body)
        # A token without a token's shape never reaches wa-account: code token, the body unread.
        self.seen.unlink()
        for bad in (None, 'v1.short.x', TOKEN + '\n', 42):
            self.assertEqual(self.handle({'op': 'report', 'from': '', 'token': bad, 'length': len(body)}, body),
                             {'error': '신고 권한을 확인하지 못했습니다. 다시 로그인한 뒤 보내세요', 'code': 'token'})
        self.assertFalse(self.seen.exists())
        # wa-account's refusal of the token comes with code token; any other code is not passed on.
        self.answer({'stdout': json.dumps({'error': '신고 권한을 확인하지 못했습니다. 다시 로그인한 뒤 보내세요', 'code': 'token'}) + '\n', 'exit': 1})
        self.assertEqual(self.handle({'op': 'report', 'from': '', 'token': TOKEN, 'length': len(body)}, body),
                         {'error': '신고 권한을 확인하지 못했습니다. 다시 로그인한 뒤 보내세요', 'code': 'token'})
        self.answer({'stdout': json.dumps({'error': 'x', 'code': 'other'}) + '\n', 'exit': 1})
        self.assertEqual(self.handle({'op': 'report', 'from': '', 'token': TOKEN, 'length': len(body)}, body), {'error': 'x'})
        self.answer({'stderr': 'wa-account: 신고가 너무 잦습니다. 한 시간 뒤 다시 보내세요\n', 'exit': 1})
        self.assertEqual(self.handle({'op': 'report', 'from': '', 'token': TOKEN, 'length': len(body)}, body),
                         {'error': '신고가 너무 잦습니다. 한 시간 뒤 다시 보내세요'})
        # A wrong id, a wrong length, a bad address, too large.
        self.answer({'stdout': '{"id": "../x"}\n'})
        self.assertIn('error', self.handle({'op': 'report', 'from': '', 'token': TOKEN, 'length': len(body)}, body))
        self.answer({'stdout': '{"id": "R-20261216-a1b2c3"}\n'})
        self.assertIn('error', self.handle({'op': 'report', 'from': '', 'token': TOKEN, 'length': 3}, body))
        self.handle({'op': 'report', 'from': 'not-an-ip', 'token': TOKEN, 'length': len(body)}, body)
        self.assertTrue(self.seen_call()['stdin'].startswith('\n'))
        self.assertIn('너무 큽니다', self.handle({'op': 'report', 'from': '', 'token': TOKEN, 'length': site.MAX_REPORT + 1}, b'')['error'])

    def test_socket_reads_the_report_after_its_line_and_refuses_a_large_one_unread(self):
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(listener.close)
        path = str(self.dir / 'site.sock')
        listener.bind(path)
        listener.listen(8)
        server = site.Server(os.dup(listener.fileno()), self.cmd(), self.site_path, self.hostkey)
        threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def ask(*chunks, wait=10):
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:
                c.settimeout(wait)
                c.connect(path)
                try:
                    for chunk in chunks:
                        c.sendall(chunk)
                except BrokenPipeError:
                    pass   # answered from its line, the rest unread
                with c.makefile('rb') as f:
                    return json.loads(f.readline())

        self.answer({'stdout': '{"id": "R-20261216-a1b2c3"}\n'})
        body = b'{"text": "' + b'x' * 300000 + b'"}'
        head = json.dumps({'op': 'report', 'from': '192.0.2.61', 'token': TOKEN, 'length': len(body)}).encode() + b'\n'
        # In one piece (the line and the start of the body together) and in two.
        self.assertEqual(ask(head + body), {'id': 'R-20261216-a1b2c3'})
        self.assertEqual(self.seen_call()['stdin'].encode(), b'192.0.2.61\n' + TOKEN.encode() + b'\n' + body)
        self.assertEqual(ask(head, body), {'id': 'R-20261216-a1b2c3'})
        # Larger than 5 MB: refused from its line, before any of it is read.
        self.seen.unlink()
        big = json.dumps({'op': 'report', 'from': '', 'token': TOKEN, 'length': site.MAX_REPORT + 1}).encode() + b'\n'
        self.assertIn('너무 큽니다', ask(big)['error'])
        self.assertFalse(self.seen.exists())
        # A body that stops short is cut off.
        with patch.object(site, 'REPORT_SECONDS', 0.3):
            self.assertIn('error', ask(head, body[:10]))
        # A bad token is refused from the line, before the body (here never sent) is read.
        bad = json.dumps({'op': 'report', 'from': '', 'token': 'x', 'length': len(body)}).encode() + b'\n'
        self.assertEqual(ask(bad, wait=3)['code'], 'token')
        # The SSO login is as before.
        self.answer({'stdout': '{"route":"local"}\n'})
        self.assertEqual(ask(json.dumps({**LOGIN, 'pubkey': KEY}).encode() + b'\n'), {'route': 'local'})
        # A report has its own slot: while one runs another is told to wait, and SSO logins still go through.
        slow = [sys.executable, '-c', 'import sys, time; sys.stdin.buffer.read(); time.sleep(1.5); print(\'{"id":"R-20261216-a1b2c3","route":"local"}\')', 'site-sso']
        server.account_cmd = slow
        results = []
        first = threading.Thread(target=lambda: results.append(ask(head + body)))
        first.start()
        time.sleep(0.5)
        second = threading.Thread(target=lambda: results.append(ask(head + body)))
        second.start()
        time.sleep(0.5)
        self.assertEqual(site.MAX_REPORTS, 2)
        self.assertEqual(ask(head + body), {'error': site.BUSY})
        self.assertEqual(ask(json.dumps({**LOGIN, 'pubkey': KEY}).encode() + b'\n'), {'route': 'local'})
        first.join()
        second.join()
        self.assertEqual(results, [{'id': 'R-20261216-a1b2c3'}] * 2)

    def test_a_late_wa_account_is_killed_with_its_children(self):
        pidfile = self.dir / 'child.pid'
        # wa-account's python, as a child that would go on holding the lock: killed with the group.
        cmd = [sys.executable, '-c', 'import subprocess, sys, time; '
               'p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"]); '
               f'open({str(pidfile)!r}, "w").write(str(p.pid)); time.sleep(60)']
        t0 = time.monotonic()
        with self.assertRaises(site.SiteError):
            site.run_account(cmd, b'', seconds=1)
        self.assertLess(time.monotonic() - t0, 10)
        pid = int(pidfile.read_text())
        for _ in range(50):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.1)
        else:
            self.fail('the child of wa-account is still running')


class TermGraceTest(unittest.TestCase):
    def script(self, d, trap):
        f = d / 'a.py'
        f.write_text('import signal, sys, time\n' + ('signal.signal(signal.SIGTERM, lambda *a: (time.sleep(1), open(%r, "w").write("done"), sys.exit(0)))\n' % str(d / 'out') if trap else '')
                     + 'sys.stdin.read()\ntime.sleep(60)\n')
        return [sys.executable, str(f)]

    def test_an_sso_login_gets_sigterm_and_time_to_finish_a_report_is_killed_at_once(self):
        import tempfile
        with tempfile.TemporaryDirectory() as t:
            d = Path(t)
            with patch.object(site, 'ACCOUNT_SECONDS', 0.5):
                with self.assertRaises(site.SiteError):
                    site.run_account(self.script(d, True), b'')
            self.assertEqual((d / 'out').read_text(), 'done')   # its SIGTERM handler ran to the end
            (d / 'out').unlink()
            t0 = time.monotonic()
            with self.assertRaises(site.SiteError):
                site.run_account(self.script(d, True), b'', seconds=0.5)
            self.assertLess(time.monotonic() - t0, 1.5)
            self.assertFalse((d / 'out').exists())


class TokenLifetimeTest(unittest.TestCase):
    KEY = b'k' * 32

    def token(self, iat, exp):
        payload = ACC['b64u'](json.dumps({'sub': 's1', 'username': 'kim', 'name': 'k', 'iat': iat, 'exp': exp}).encode())
        return 'v1.' + payload + '.' + ACC['report_sign'](self.KEY, payload)

    def test_refuses_a_token_that_lives_longer_than_thirty_days_or_starts_in_the_future(self):
        now, day = 1_800_000_000, 86400
        verify = lambda t: ACC['report_verify'](self.KEY, t, now)
        self.assertIsNotNone(verify(ACC['report_issue'](self.KEY, 's1', 'kim', 'k', now)))
        self.assertIsNotNone(verify(self.token(now - day, now - day + 30 * day + 30)))   # inside the skew
        self.assertIsNone(verify(self.token(now - day, now - day + 30 * day + 3600)))     # 30 days and an hour
        self.assertIsNone(verify(self.token(now - day, now + 3650 * day)))                # years
        self.assertIsNotNone(verify(self.token(now + 30, now + 30 + 30 * day)))
        self.assertIsNone(verify(self.token(now + 3600, now + 3600 + 30 * day)))         # issued in the future


class ScrubTest(unittest.TestCase):
    def test_misses_of_the_first_version(self):
        scrub = SCRUB['scrub']
        for text, want in [
            ('DB_PASSWORD=hunter2xx', 'DB_PASSWORD=[가림]'),
            ('AWS_SECRET_ACCESS_KEY=abcdEFGH1234', 'AWS_SECRET_ACCESS_KEY=[가림]'),
            ('{"accessToken":"abcdefghij123"}', '{"accessToken":"[가림]"}'),
            ('clientSecret: abcdefgh123', 'clientSecret: [가림]'),
            ('refreshToken=a privateKey=b apiKey=c', 'refreshToken=[가림] privateKey=[가림] apiKey=[가림]'),
            ('https://bob:Sup3rPass@git.example/x', 'https://bob:[가림]@git.example/x'),
            ('"password": "two words here"', '"password": "[가림]"'),
            ('exit code: 255 state=ok', 'exit code: 255 state=ok'),
        ]:
            self.assertEqual(scrub(text), want, text)

    def test_5_mb_built_to_backtrack_takes_under_2_s_each(self):
        scrub = SCRUB['scrub']
        for text in ('eyJ' * 1700000, 'eyJa.' * 1000000, 'a_token=' * 625000, ('token' * 8 + ' ') * 122000,
                     'a_' * 2500000, '://a:' * 1000000, 'authorization:' * 357000, 'bearer ' * 714000,
                     'password="' * 500000, ('x' * 40 + '=') * 122000, 'v1.' * 1700000, 'Cookie: ' * 625000):
            t0 = time.monotonic()
            scrub(text)
            self.assertLess(time.monotonic() - t0, 2, text[:20])


class DownloadReportTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.sock = self.root / 'site.sock'
        self.seen = []
        self.answer = {'id': 'R-20261216-a1b2c3'}
        outer = self

        class Helper(socketserver.StreamRequestHandler):
            def handle(self):
                head = json.loads(self.rfile.readline(65536))
                body = self.rfile.read(head['length']) if head.get('op') == 'report' else b''
                outer.seen.append((head, body))
                self.wfile.write(json.dumps(outer.answer).encode() + b'\n')

        self.helper = socketserver.UnixStreamServer(str(self.sock), Helper)
        self.start(self.helper)
        self.proxy = None
        self.up()

    def start(self, server):
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def up(self):
        self.http = download.HttpServer(('127.0.0.1', 0), download.Download)
        self.http.releases = download.Releases('127.0.0.1:1', self.root, self.root / 'u', self.root,
                                               release_dir=self.root, site_socket=self.sock, proxy=self.proxy)
        self.start(self.http)

    def post(self, path, body, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.http.server_port, timeout=5)
        try:
            conn.request('POST', path, body, {'Content-Type': 'application/json', **(headers or {})})
            r = conn.getresponse()
            return r.status, json.loads(r.read() or b'null')
        finally:
            conn.close()

    def test_report_forwarded_with_its_length_address_and_token(self):
        body = json.dumps({'text': '안녕', 'extra': 1}).encode()
        tok = {'X-Report-Token': TOKEN}
        self.assertEqual(self.post('/site/report', body, {'X-Real-IP': '203.0.113.9', **tok}), (200, {'id': 'R-20261216-a1b2c3'}))
        self.assertEqual(self.seen, [({'op': 'report', 'from': '127.0.0.1', 'token': TOKEN, 'length': len(body)}, body)])
        self.proxy = '127.0.0.1'
        self.up()
        self.post('/site/report', body, {'X-Real-IP': '203.0.113.9', **tok})
        self.assertEqual(self.seen[-1][0]['from'], '203.0.113.9')
        self.answer = {'error': '신고 권한을 확인하지 못했습니다. 다시 로그인한 뒤 보내세요', 'code': 'token'}
        self.assertEqual(self.post('/site/report', body, tok), (400, self.answer))

    def test_report_without_a_token_is_refused_unread_and_an_address_that_keeps_failing_waits(self):
        nothing = {'error': '신고 권한을 확인하지 못했습니다. 다시 로그인한 뒤 보내세요', 'code': 'token'}
        # No token, or not a token: refused before the body is read (only the headers are sent here).
        for header in ('', 'X-Report-Token: v1.short.x\r\n'):
            with socket.create_connection(('127.0.0.1', self.http.server_port), timeout=5) as c:
                c.sendall(('POST /site/report HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n'
                           f'{header}Content-Length: 1000\r\n\r\n').encode())
                with c.makefile('rb') as f:
                    self.assertIn(b' 400 ', f.readline())
                    self.assertEqual(json.loads(f.read().split(b'\r\n\r\n', 1)[1]), nothing)
        self.assertEqual(self.seen, [])
        # wa-account's refusals count too: the fifth failure in ten minutes shuts the address out, unread.
        self.answer = nothing
        for _ in range(3):
            self.assertEqual(self.post('/site/report', b'{}', {'X-Report-Token': TOKEN})[0], 400)
        self.assertEqual(len(self.seen), 3)
        status, answer = self.post('/site/report', b'{}', {'X-Report-Token': TOKEN})
        self.assertEqual(status, 429)
        self.assertIn('10분 뒤', answer['error'])
        self.assertEqual(len(self.seen), 3)
        # Ten minutes on, it may send again.
        later = time.monotonic() + download.REPORT_FAIL_SECONDS + 1
        with patch.object(download.time, 'monotonic', return_value=later):
            self.answer = {'id': 'R-20261216-a1b2c3'}
            self.assertEqual(self.post('/site/report', b'{}', {'X-Report-Token': TOKEN}), (200, self.answer))

    def test_report_over_5_mb_is_413_before_its_body_is_read(self):
        # Only the headers go: a service that tried to read the body would wait for it instead of answering.
        with socket.create_connection(('127.0.0.1', self.http.server_port), timeout=5) as c:
            c.sendall(('POST /site/report HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n'
                       f'X-Report-Token: {TOKEN}\r\nContent-Length: {download.MAX_REPORT + 1}\r\n\r\n').encode())
            with c.makefile('rb') as f:
                status = f.readline()
                rest = f.read()
        self.assertIn(b' 413 ', status)
        self.assertIn('너무 큽니다', json.loads(rest.split(b'\r\n\r\n', 1)[1])['error'])
        self.assertEqual(self.seen, [])
        # No length, or not JSON: 400, nothing forwarded.
        with socket.create_connection(('127.0.0.1', self.http.server_port), timeout=5) as c:
            c.sendall(f'POST /site/report HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nX-Report-Token: {TOKEN}\r\n\r\n'.encode())
            self.assertIn(b' 400 ', c.makefile('rb').readline())
        self.assertEqual(self.post('/site/report', b'{}', {'Content-Type': 'text/plain', 'X-Report-Token': TOKEN})[0], 400)
        self.assertEqual(self.seen, [])

    def test_report_token_forwards_three_fields_and_its_op(self):
        self.answer = {'reportToken': TOKEN, 'username': 'kim', 'name': '김'}
        sent = {'code': 'c', 'verifier': 'v', 'redirect': 'r', 'pubkey': 'k', 'op': 'report', 'from': '9.9.9.9'}
        self.assertEqual(self.post('/site/report-token', json.dumps(sent).encode()), (200, self.answer))
        self.assertEqual(self.seen[0][0], {'op': 'report-token', 'code': 'c', 'verifier': 'v', 'redirect': 'r', 'from': '127.0.0.1'})
        self.answer = {'error': 'SSO 로그인 정보가 올바르지 않습니다. 다시 로그인하세요'}
        self.assertEqual(self.post('/site/report-token', b'{}'), (400, self.answer))
        self.assertEqual(self.post('/site/report-token', b'x' * 8193)[0], 413)
        self.sock.unlink()
        status, body = self.post('/site/report-token', b'{}')
        self.assertEqual(status, 502)
        self.assertEqual(self.post('/site/report', b'{}', {'X-Report-Token': TOKEN})[0], 502)
        conn = http.client.HTTPConnection('127.0.0.1', self.http.server_port, timeout=5)
        conn.request('POST', '/site/reports', b'{}', {'Content-Type': 'application/json'})
        self.assertEqual(conn.getresponse().status, 404)
        conn.close()


if __name__ == '__main__':
    unittest.main()
