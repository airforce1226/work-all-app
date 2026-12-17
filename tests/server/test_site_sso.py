import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / 'server' / 'wa-site-sso'
loader = importlib.machinery.SourceFileLoader('work_all_site_sso', str(SOURCE))
spec = importlib.util.spec_from_loader(loader.name, loader)
site = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = site
loader.exec_module(site)

KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A' * 43 + ' pc@example.test'
HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'B' * 43
GOOD = {'code': 'abcdefgh1234', 'verifier': 'v' * 43, 'redirect': 'http://127.0.0.1:41234/callback',
        'pubkey': KEY, 'from': '192.0.2.60'}

# Stands in for wa-account: keeps what it got (body and arguments) and answers as told in a spec file.
FAKE = r'''
import json, sys
spec = json.load(open(sys.argv[1]))
with open(spec['seen'], 'w') as f:
    json.dump({'argv': sys.argv[2:], 'body': json.loads(sys.stdin.read())}, f)
sys.stdout.write(spec.get('stdout', ''))
sys.stderr.write(spec.get('stderr', ''))
sys.exit(spec.get('exit', 0))
'''


class SiteSsoTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.fake = self.dir / 'fake-account.py'
        self.fake.write_text(FAKE)
        self.spec = self.dir / 'spec.json'
        self.seen = self.dir / 'seen.json'
        self.site_path = self.dir / 'site.json'
        self.site_path.write_text(json.dumps({'host': '192.0.2.10', 'port': 22}))
        self.site_path.chmod(0o644)
        self.hostkey = self.dir / 'ssh_host_ed25519_key.pub'
        self.hostkey.write_text(HOST_KEY + ' root@example.test\n')
        self.hostkey.chmod(0o644)
        self.answer({'stdout': '{"route":"local"}\n'})
        quiet = patch.object(site, 'note')
        quiet.start()
        self.addCleanup(quiet.stop)

    def answer(self, spec):
        self.spec.write_text(json.dumps({'seen': str(self.seen), **spec}))

    def cmd(self):
        return [sys.executable, '-I', str(self.fake), str(self.spec), 'site-sso']

    def handle(self, body=GOOD, raw=None):
        line = raw if raw is not None else json.dumps(body).encode() + b'\n'
        return site.handle(line, self.cmd(), self.site_path, self.hostkey)

    def test_bad_input_is_an_error_and_never_reaches_wa_account(self):
        bad = [
            {**GOOD, 'code': 'short'},
            {**GOOD, 'code': 'has space in it'},
            {**GOOD, 'verifier': 'v' * 42},
            {**GOOD, 'verifier': 'v' * 129},
            {**GOOD, 'redirect': 'http://localhost:41234/callback'},
            {**GOOD, 'redirect': 'http://127.0.0.1:80/callback'},
            {**GOOD, 'redirect': 'http://127.0.0.1:70000/callback'},
            {**GOOD, 'redirect': 'http://127.0.0.1:41234/callback\n'},
            {**GOOD, 'pubkey': 'ssh-rsa AAAAB3NzaC1yc2E'},
            {**GOOD, 'pubkey': KEY + '\nssh-ed25519 AAAA'},
            {k: v for k, v in GOOD.items() if k != 'pubkey'},
            {**GOOD, 'code': 12345678},
        ]
        for body in bad:
            with self.subTest(body=body):
                result = self.handle(body)
                self.assertEqual(list(result), ['error'])
                self.assertIsInstance(result['error'], str)
                self.assertFalse(self.seen.exists())
        for raw in (b'not json\n', b'[1,2]\n', b'"text"\n', b'\xff\xfe\n', b'{' + b' ' * site.MAX_BODY + b'}\n'):
            with self.subTest(raw=raw[:20]):
                self.assertEqual(list(self.handle(raw=raw)), ['error'])
                self.assertFalse(self.seen.exists())

    def test_local_answer_is_passed_on_without_server(self):
        self.assertEqual(self.handle(), {'route': 'local'})
        seen = json.loads(self.seen.read_text())
        self.assertEqual(seen['argv'], ['site-sso'])
        # Only the five fields: the route is wa-account's own, mobile is never asked for.
        self.assertEqual(seen['body'], GOOD)

    def test_caller_cannot_add_route_or_mobile_and_from_must_be_an_address(self):
        self.handle({**GOOD, 'route': 'server', 'mobile': True, 'user': 'root', 'from': 'not-an-ip'})
        body = json.loads(self.seen.read_text())['body']
        self.assertEqual(set(body), {'code', 'verifier', 'redirect', 'pubkey', 'from'})
        self.assertEqual(body['from'], '')
        self.handle({k: v for k, v in GOOD.items() if k != 'from'})
        self.assertEqual(json.loads(self.seen.read_text())['body']['from'], '')

    def test_server_answer_gets_the_site_address_and_host_key(self):
        self.answer({'stdout': 'DRY: noise\n{"user":"kim","name":"김철수","created":true,"route":"server"}\n'})
        self.assertEqual(self.handle(), {
            'route': 'server', 'user': 'kim', 'name': '김철수', 'created': True,
            'server': {'host': '192.0.2.10', 'port': 22, 'hostKeys': [HOST_KEY]},
        })
        self.answer({'stdout': '{"route":"server","user":"lee","existing":true}\n'})
        self.assertEqual(self.handle(), {
            'route': 'server', 'user': 'lee', 'existing': True,
            'server': {'host': '192.0.2.10', 'port': 22, 'hostKeys': [HOST_KEY]},
        })
        self.site_path.write_text(json.dumps({'host': 'work.example.test', 'port': 2222}))
        self.assertEqual(self.handle()['server']['port'], 2222)

    def test_missing_or_broken_site_settings_are_an_error_for_the_admin(self):
        self.answer({'stdout': '{"route":"server","user":"kim","name":"김철수","created":false}\n'})
        broken = [None, '', '{', '[]', '{"host": "192.0.2.10"}', '{"host": "-oProxyCommand=x", "port": 22}',
                  '{"host": "192.0.2.10", "port": 0}', '{"host": "192.0.2.10", "port": "22"}',
                  '{"host": "192.0.2.10", "port": true}', '{"host": "a b", "port": 22}']
        for text in broken:
            with self.subTest(site=text):
                if text is None:
                    self.site_path.unlink(missing_ok=True)
                else:
                    self.site_path.write_text(text)
                    self.site_path.chmod(0o644)
                result = self.handle()
                self.assertEqual(list(result), ['error'])
                self.assertIn('관리자', result['error'])
        self.site_path.write_text(json.dumps({'host': '192.0.2.10', 'port': 22}))
        self.site_path.chmod(0o666)
        self.assertIn('관리자', self.handle()['error'])
        self.site_path.chmod(0o644)
        for text in (None, '', 'ssh-rsa AAAAB3NzaC1yc2E root@x\n', 'ssh-ed25519 short\n'):
            with self.subTest(hostkey=text):
                if text is None:
                    self.hostkey.unlink(missing_ok=True)
                else:
                    self.hostkey.write_text(text)
                    self.hostkey.chmod(0o644)
                self.assertIn('관리자', self.handle()['error'])
        # A local answer needs no site settings.
        self.answer({'stdout': '{"route":"local"}\n'})
        self.assertEqual(self.handle(), {'route': 'local'})

    def test_wa_account_errors_are_passed_on(self):
        self.answer({'exit': 1, 'stdout': '{"error": "SSO 로그인이 만료되었습니다. 다시 로그인하세요"}\n'})
        self.assertEqual(self.handle(), {'error': 'SSO 로그인이 만료되었습니다. 다시 로그인하세요'})
        self.answer({'exit': 1, 'stderr': 'something\nwa-account: 잠시 뒤 다시 하세요\n'})
        self.assertEqual(self.handle(), {'error': '잠시 뒤 다시 하세요'})
        self.answer({'exit': 1, 'stderr': 'Traceback: secret stuff\n'})
        self.assertEqual(list(self.handle()), ['error'])
        self.assertNotIn('secret', self.handle()['error'])
        # A success that is not one of the known answers is never taken for local or server.
        for out in ('', 'garbage\n', '{"route":"other"}\n', '{"route":"server","user":"Bad User","name":"x","created":true}\n',
                    '{"route":"server","user":"kim","name":"x","created":"yes"}\n', '{"user":"kim","name":"x","created":true}\n',
                    '{"error":"x"}\n'):
            with self.subTest(stdout=out):
                self.answer({'stdout': out})
                self.assertEqual(list(self.handle()), ['error'])

    def test_wa_account_that_hangs_is_cut_off(self):
        with patch.object(site, 'ACCOUNT_SECONDS', 0.5):
            started = time.monotonic()
            result = site.handle(json.dumps(GOOD).encode(), [sys.executable, '-c', 'import time; time.sleep(30)'],
                                 self.site_path, self.hostkey)
        self.assertEqual(list(result), ['error'])
        self.assertLess(time.monotonic() - started, 10)

    def test_test_stand_in_counts_only_when_not_root(self):
        with patch.dict(os.environ, {'WA_SITE_TEST_ACCOUNT': 'bash /tmp/fake wa'}):
            self.assertEqual(site.account_command(), ['bash', '/tmp/fake', 'wa', 'site-sso'])
            with patch.object(site.os, 'geteuid', return_value=0):
                self.assertEqual(site.account_command(), ['/usr/local/sbin/wa-account', 'site-sso'])
        with patch.dict(os.environ, {'WA_SITE_TEST_ACCOUNT': ''}):
            self.assertEqual(site.account_command(), ['/usr/local/sbin/wa-account', 'site-sso'])

    def test_socket_answers_one_line_and_limits_slow_and_large_requests(self):
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(listener.close)
        path = str(self.dir / 'site.sock')
        listener.bind(path)
        listener.listen(8)
        server = site.Server(os.dup(listener.fileno()), self.cmd(), self.site_path, self.hostkey)
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def ask(data, wait=5):
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:
                c.settimeout(wait)
                c.connect(path)
                c.sendall(data)
                with c.makefile('rb') as f:
                    return json.loads(f.readline())

        self.assertEqual(ask(json.dumps(GOOD).encode() + b'\n'), {'route': 'local'})
        self.assertEqual(list(ask(b'x' * (site.MAX_BODY + 10) + b'\n')), ['error'])
        with patch.object(site, 'BODY_SECONDS', 0.3):
            self.assertEqual(list(ask(b'{"code": ', wait=5)), ['error'])
        # Only so many at once: a fifth caller while four are busy is told to try again.
        self.answer({'stdout': '{"route":"local"}\n'})
        slow = [sys.executable, '-c', 'import sys, time; sys.stdin.read(); time.sleep(1.5); print(\'{"route":"local"}\')']
        server.account_cmd = slow
        results = []
        threads = [threading.Thread(target=lambda: results.append(ask(json.dumps(GOOD).encode() + b'\n')))
                   for _ in range(site.MAX_ACTIVE)]
        for t in threads:
            t.start()
        time.sleep(0.5)
        busy = ask(json.dumps(GOOD).encode() + b'\n')
        for t in threads:
            t.join()
        self.assertEqual(list(busy), ['error'])
        self.assertEqual(results, [{'route': 'local'}] * site.MAX_ACTIVE)

    def test_main_needs_the_systemd_socket(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith('LISTEN_')}
        r = subprocess.run([sys.executable, '-I', str(SOURCE)], env=env, capture_output=True, timeout=10)
        self.assertNotEqual(r.returncode, 0)

    def test_main_serves_the_socket_systemd_hands_over_and_passes_wa_accounts_own_error(self):
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.addCleanup(listener.close)
        path = str(self.dir / 'main.sock')
        listener.bind(path)
        listener.listen(8)
        # As systemd starts it: the socket as fd 3, LISTEN_PID its own pid (exec keeps the pid).
        start = ('import os, sys; os.dup2(int(sys.argv[1]), 3); os.environ["LISTEN_PID"] = str(os.getpid()); '
                 'os.execv(sys.executable, [sys.executable, "-I", sys.argv[2]])')
        env = {**os.environ, 'LISTEN_FDS': '1', 'WA_SITE_TEST_ACCOUNT': 'bash ' + str(ROOT / 'server' / 'wa-account')}
        env.pop('WA_ACCOUNT_DRY', None)
        proc = subprocess.Popen([sys.executable, '-I', '-c', start, str(listener.fileno()), str(SOURCE)],
                                env=env, pass_fds=(listener.fileno(),), stderr=subprocess.DEVNULL)
        self.addCleanup(proc.wait, 5)
        self.addCleanup(proc.kill)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:
            c.settimeout(20)
            c.connect(path)
            c.sendall(json.dumps(GOOD).encode() + b'\n')
            with c.makefile('rb') as f:
                answer = json.loads(f.readline())
        # The real wa-account, run by someone other than root, refuses site-sso on stderr: passed on as is.
        self.assertEqual(answer, {'error': 'site-sso는 root가 직접 실행할 때만 씁니다'})
        self.assertIsNone(proc.poll())

    def test_units_and_installer(self):
        unit = (ROOT / 'server' / 'work-all-site-sso.socket').read_text()
        for line in ('ListenStream=/run/work-all-site-sso.sock', 'SocketUser=root', 'SocketGroup=wa-site',
                     'SocketMode=0660', 'Accept=no'):
            self.assertIn(line + '\n', unit)
        service = (ROOT / 'server' / 'work-all-site-sso.service').read_text()
        self.assertIn('ExecStart=/usr/bin/python3 -I /usr/local/sbin/wa-site-sso\n', service)
        self.assertIn('PrivateTmp=yes\n', service)
        # wa-account makes accounts (useradd, homes under /home, authorized_keys): root, not a sandboxed user.
        directives = [x.split('=', 1)[0] for x in service.splitlines() if '=' in x and not x.startswith('#')]
        for blocked in ('DynamicUser', 'User', 'Group', 'NoNewPrivileges', 'CapabilityBoundingSet', 'ProtectSystem',
                        'ProtectHome', 'ReadOnlyPaths', 'InaccessiblePaths', 'DevicePolicy', 'DeviceAllow',
                        'ProtectClock', 'RestrictAddressFamilies', 'SystemCallFilter'):
            self.assertNotIn(blocked, directives)
        installer = ROOT / 'server' / 'install-site-sso.sh'
        self.assertEqual(subprocess.run(['bash', '-n', str(installer)]).returncode, 0)
        text = installer.read_text()
        for part in ('groupadd', 'wa-site', '/usr/local/sbin/wa-site-sso', '/etc/work-all/site.json',
                     'systemctl enable --now work-all-site-sso.socket', '--check', '--host', '--port'):
            self.assertIn(part, text)
        # run as root from a checkout: the syntax check writes no root-owned __pycache__ there
        self.assertNotIn('py_compile', text)
        self.assertIn('compile(open(sys.argv[1], "rb").read(), sys.argv[1], "exec")', text)
        self.assertEqual(SOURCE.read_text().splitlines()[0], '#!/usr/bin/python3 -I')


if __name__ == '__main__':
    unittest.main()
