import hashlib
import importlib.machinery
import io
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).resolve().parents[2] / 'server' / 'wa-gate'
gate = importlib.machinery.SourceFileLoader('work_all_gate', str(SOURCE)).load_module()
KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'A' * 43
OTHER = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI' + 'B' * 43


class MobileSsoTest(unittest.TestCase):
    def test_mobile_key_is_restricted_expires_and_preserves_unmanaged_lines(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            keys = home / '.ssh' / 'authorized_keys'
            gate.add_mobile_key(home, 1800000000, KEY)
            first = keys.read_text()
            self.assertIn(f'restrict,command="/usr/local/sbin/wa-gate --mobile {1800000000 + gate.MOBILE_LIFETIME}",expiry-time="', first)
            self.assertTrue(first.endswith(f' {KEY} work-all-mobile\n'))
            self.assertEqual(keys.stat().st_mode & 0o777, 0o600)
            with keys.open('a') as f:
                f.write('# Keep this unrelated entry\n')
            gate.add_mobile_key(home, 1800000100, KEY)
            self.assertEqual(keys.read_text().count(KEY), 1)
            gate.add_mobile_key(home, 1800000101 + gate.MOBILE_LIFETIME, OTHER)
            self.assertNotIn(KEY, keys.read_text())
            self.assertIn('# Keep this unrelated entry\n', keys.read_text())
            self.assertIn(OTHER, keys.read_text())
            keys.write_text(f'{KEY} existing-device\n')
            with self.assertRaises(ValueError):
                gate.add_mobile_key(home, 1800000000, KEY)
            self.assertEqual(keys.read_text(), f'{KEY} existing-device\n')
            keys.unlink()
            keys.symlink_to(home / 'anything')
            with self.assertRaises(OSError):
                gate.add_mobile_key(home, 1800000000, KEY)

    def test_existing_mobile_keys_are_preserved_then_pruned(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            gate.add_mobile_key(home, 1800000000, KEY)
            keys = home / '.ssh' / 'authorized_keys'
            old = keys.read_text().replace(f' --mobile {1800000000 + gate.MOBILE_LIFETIME}', ' --mobile')
            keys.write_text(old)
            gate.add_mobile_key(home, 1800000100, OTHER)
            self.assertTrue(keys.read_text().startswith(old))
            gate.add_mobile_key(home, 1800000101 + gate.MOBILE_LIFETIME, OTHER)
            self.assertNotIn(KEY, keys.read_text())

    def test_mobile_command_has_fixed_tmux_actions_and_refuses_other_input(self):
        with patch.object(gate, 'mobile_tmux') as tmux:
            output = io.BytesIO()
            gate.mobile_command('wa-mobile-panes', output)
            tmux.assert_called_once_with(['list-panes', '-a', '-F', gate.PANE_FORMAT], output)
            tmux.reset_mock()
            gate.mobile_command('wa-mobile-screen %17', output)
            tmux.assert_called_once_with(['capture-pane', '-p', '-J', '-S', '-80', '-t', '%17'], output)
            for bad in ('', 'internal-sftp', 'wa-mobile-screen %17; id', 'wa-mobile-screen @1',
                        'wa-mobile-android-apk ../../etc/passwd', 'wa-mobile-panes\n',
                        'wa-mobile-link --shell', 'wa-mobile-link\n'):
                with self.assertRaises(ValueError):
                    gate.mobile_command(bad, output)
            self.assertEqual(tmux.call_count, 1)

    def test_mobile_link_uses_only_admin_installed_worker_with_key_expiry(self):
        node = Path('/immutable/runtime/bin/node')
        app = Path('/immutable/runtime/app/lib/mobile-server.js')
        fake_account = SimpleNamespace(pw_name='work-user', pw_dir='/home/work-user')
        with (patch.object(gate.time, 'time', return_value=1800000000.75),
              patch.object(gate, 'mobile_runtime', return_value=(node, app)) as runtime,
              patch.object(gate.pwd, 'getpwuid', return_value=fake_account),
              patch.object(gate.os, 'execve') as execve,
              patch.dict(gate.os.environ, {'NODE_OPTIONS': '--inspect', 'NODE_PATH': '/untrusted'})):
            for expires in (None, 1799999999, 1800000002, 1800000003 + gate.MOBILE_LIFETIME):
                with self.assertRaises(ValueError):
                    gate.mobile_command('wa-mobile-link', io.BytesIO(), expires=expires)
            runtime.assert_not_called()
            gate.mobile_command('wa-mobile-link', io.BytesIO(), expires=1800000100)
            program, args, env = execve.call_args.args
            self.assertEqual(program, '/usr/bin/timeout')
            self.assertEqual(args, ['timeout', '--kill-after=1s', '98', str(node), '--no-global-search-paths', str(app)])
            self.assertEqual(env['HOME'], '/home/work-user')
            self.assertEqual(env['PATH'], '/usr/local/bin:/usr/bin:/bin:/snap/bin')
            self.assertNotIn('NODE_PATH', env)
            self.assertNotIn('NODE_OPTIONS', env)

    def test_artifact_commands_serve_the_manifest_and_only_the_current_hashed_apk(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            content = b'test.apk.'
            name = 'work-all-81.apk'
            manifest = {'code': 81, 'file': name, 'size': len(content), 'sha256': hashlib.sha256(content).hexdigest()}
            path = directory / name
            path.write_bytes(content)
            (directory / 'android.json').write_text(json.dumps(manifest), encoding='ascii')
            stdout = io.BytesIO()
            gate.mobile_command('wa-mobile-android-manifest', stdout, directory)
            self.assertEqual(json.loads(stdout.getvalue()), manifest)
            stdout = io.BytesIO()
            gate.mobile_command(f'wa-mobile-android-apk {name}', stdout, directory)
            self.assertEqual(stdout.getvalue(), content)
            with self.assertRaises(ValueError):
                gate.mobile_command('wa-mobile-android-apk work-all-80.apk', io.BytesIO(), directory)
            path.write_bytes(b'invalid!!')
            with self.assertRaises(ValueError):
                gate.mobile_command(f'wa-mobile-android-apk {name}', io.BytesIO(), directory)
            path.rename(directory / 'other.apk')
            os.symlink(directory / 'other.apk', path)
            with self.assertRaises(OSError):
                gate.mobile_command(f'wa-mobile-android-apk {name}', io.BytesIO(), directory)

    def test_ios_commands_give_the_version_and_pass_on_the_install_link(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            (directory / 'ios.json').write_text(json.dumps({
                'version': '0.1.32', 'build': 32, 'bundleId': 'kr.workall.app', 'file': 'work-all-32.ipa',
                'size': 5, 'sha256': '0' * 64}))
            self.assertEqual(gate.mobile_ios_manifest(directory), {'build': 32, 'version': '0.1.32'})
            with patch.object(gate, 'IPA_DIR', directory / 'none'):
                output = io.BytesIO()
                gate.mobile_command('wa-mobile-ios-manifest', output)
                self.assertEqual(json.loads(output.getvalue()), {'error': 'noipa'})
            (directory / 'ios.json').write_text(json.dumps({'version': '0.1.32', 'build': 32, 'file': 'x.ipa'}))
            with self.assertRaises(ValueError):
                gate.mobile_ios_manifest(directory)
            sock = str(directory / 'install.sock')
            answer = {'token': 'T' * 43, 'url': 'itms-services://?action=download-manifest&url=x'}
            got = []
            import socketserver, threading

            class Handler(socketserver.StreamRequestHandler):
                def handle(self):
                    got.append(self.rfile.readline(64))
                    self.wfile.write(json.dumps(answer).encode() + b'\n')
            with socketserver.UnixStreamServer(sock, Handler) as server:
                threading.Thread(target=server.handle_request, daemon=True).start()
                output = io.BytesIO()
                gate.mobile_ios_install(output, sock)
            self.assertEqual(got, [b'issue-ios\n'])
            self.assertEqual(json.loads(output.getvalue()), answer)


if __name__ == '__main__':
    unittest.main()
