import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import pwd
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import threading
import unittest
from unittest.mock import Mock, patch


SOURCE = Path(__file__).resolve().parents[2] / 'server' / 'wa-company-model'
loader = importlib.machinery.SourceFileLoader('work_all_company_model', str(SOURCE))
spec = importlib.util.spec_from_loader(loader.name, loader)
model = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = model
loader.exec_module(model)

SAMPLE = {'baseUrl': 'http://10.2.3.4:8123/v1/', 'model': 'test-model', 'token': 'fixture-key'}
PROFILE = model.Profile('http', '10.2.3.4', 8123, 'test-model', 'fixture-key')


class CompanyModelTest(unittest.TestCase):
    def test_profile_validation_accepts_the_systemd_copy_and_rejects_unsafe_source(self):
        with TemporaryDirectory() as temp:
            profile = Path(temp) / 'profile'
            profile.write_text(json.dumps(SAMPLE))
            profile.chmod(0o600)
            self.assertEqual(model.load_profile(profile), PROFILE)
            self.assertNotIn(SAMPLE['token'], repr(PROFILE))
            profile.chmod(0o440)
            with self.assertRaises(ValueError):
                model.load_profile(profile)
            self.assertEqual(model.load_profile(profile, systemd_credential=True), PROFILE)
            link = Path(temp) / 'link'
            link.symlink_to(profile)
            with self.assertRaises(OSError):
                model.load_profile(link, systemd_credential=True)
            profile.chmod(0o600)
            for address in ('http://198.51.100.1', 'https://example.com', 'http://127.0.0.1',
                            'http://10.2.3.4:0', 'http://10.2.3.4/private', 'http://user@10.2.3.4'):
                profile.write_text(json.dumps({**SAMPLE, 'baseUrl': address}))
                with self.subTest(address=address), self.assertRaises(ValueError):
                    model.load_profile(profile)
            profile.write_text(json.dumps({**SAMPLE, 'token': 'Bearer fixture-key'}))
            result = subprocess.run([sys.executable, '-I', str(SOURCE), '--check-config', str(profile)],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 1)
            self.assertNotIn(SAMPLE['token'], result.stdout + result.stderr)

    def test_upstream_requests_use_only_the_configured_model_and_key(self):
        connection = Mock()
        response = connection.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"choices":[{"finish_reason":"stop","message":{"content":"answer"}}]}'
        for purpose in ('summary', 'refine'):
            with self.subTest(purpose=purpose), patch.object(model.http.client, 'HTTPConnection', return_value=connection) as create:
                self.assertEqual(model.complete(PROFILE, purpose, '테스트'), {'text': 'answer'})
                create.assert_called_once_with('10.2.3.4', 8123, timeout=model.UPSTREAM_TIMEOUT)
                args, kwargs = connection.request.call_args
                self.assertEqual(args, ('POST', '/v1/chat/completions'))
                self.assertEqual(kwargs['headers']['Authorization'], 'Bearer fixture-key')
                body = json.loads(kwargs['body'])
                self.assertEqual(body['model'], 'test-model')
                self.assertFalse(body['stream'])
                self.assertFalse(body['chat_template_kwargs']['enable_thinking'])
                self.assertEqual(body['messages'][-1], {'role': 'user', 'content': '테스트'})
                self.assertEqual(len(body['messages']), 1 if purpose == 'summary' else 2)
                if purpose == 'refine':
                    self.assertEqual(body['messages'][0]['role'], 'system')
                    self.assertIn('Rewrite', body['messages'][0]['content'])

    def test_upstream_failure_codes_do_not_expose_response_details(self):
        connection = Mock()
        response = connection.getresponse.return_value
        with patch.object(model.http.client, 'HTTPConnection', return_value=connection):
            for status, error in ((401, 'auth'), (403, 'auth'), (429, 'busy'), (302, 'upstream'), (500, 'upstream')):
                with self.subTest(status=status):
                    response.status = status
                    self.assertEqual(model.complete(PROFILE, 'summary', 'example'), {'error': error})
                    response.read.assert_not_called()
            response.status = 200
            for raw in (b'x' * (model.RESPONSE_LIMIT + 1), b'not-json',
                        b'{"choices":[{"finish_reason":"length","message":{"content":"truncated"}}]}'):
                response.read.return_value = raw
                self.assertEqual(model.complete(PROFILE, 'summary', 'example'), {'error': 'output'})
            response.read.side_effect = TimeoutError('upstream exception text')
            self.assertEqual(model.complete(PROFILE, 'summary', 'example'), {'error': 'timeout'})

    def test_unix_peer_gate_and_frame_bounds(self):
        uid = os.getuid()
        account = pwd.getpwuid(uid)
        denied_server = model.Server(PROFILE, set())
        approved_server = model.Server(PROFILE, {account.pw_gid})

        def exchange(server, request=None):
            peer, client = socket.socketpair()
            with peer, peer.makefile('rb') as stream:
                peer.settimeout(2)
                server.start_client(client)
                if request is not None:
                    peer.sendall(request)
                    peer.shutdown(socket.SHUT_WR)
                return json.loads(stream.readline())

        with patch.object(model, 'complete', return_value={'text': '결과'}) as complete:
            self.assertEqual(exchange(denied_server), {'error': 'access'})
            for value in ({'purpose': 'refine', 'prompt': 'a', 'model': 'other'},
                          {'purpose': 'refine', 'prompt': 'a' * 4001},
                          {'purpose': ['refine'], 'prompt': 'a'},
                          {'purpose': 'other', 'prompt': 'a'},
                          {'purpose': 'summary', 'prompt': '\ud800'}):
                self.assertEqual(exchange(approved_server, json.dumps(value).encode() + b'\n'), {'error': 'output'})
                complete.assert_not_called()
            request = json.dumps({'purpose': 'summary', 'prompt': '한' * 55000}, ensure_ascii=False).encode() + b'\n'
            self.assertEqual(exchange(approved_server, request), {'text': '결과'})
            complete.assert_called_once_with(PROFILE, 'summary', '한' * 55000)

    def test_concurrency_reserves_slots_before_the_client_sends_a_prompt(self):
        account = pwd.getpwuid(os.getuid())
        server = model.Server(PROFILE, {account.pw_gid})
        waiting, first = socket.socketpair()
        peer, second = socket.socketpair()
        workers = []

        def track_thread(**kwargs):
            worker = real_thread(**kwargs)
            workers.append(worker)
            return worker

        real_thread = threading.Thread
        with waiting, peer, peer.makefile('rb') as stream:
            peer.settimeout(2)
            with patch.object(model, 'MAX_PER_USER', 1), patch.object(model.threading, 'Thread', side_effect=track_thread):
                server.start_client(first)
                server.start_client(second)
                self.assertEqual(json.loads(stream.readline()), {'error': 'busy'})
                waiting.shutdown(socket.SHUT_WR)
                workers[0].join(timeout=2)
                self.assertFalse(workers[0].is_alive())
                self.assertFalse(server.active)


if __name__ == '__main__':
    unittest.main()
