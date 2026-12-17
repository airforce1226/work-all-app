"""Run as the connected work-server user. Install packages from the server's local catalog."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile


AGENTS = ('claude', 'codex')
SKILL_ID = re.compile(r'[a-z][a-z0-9-]{0,63}')
VERSION = re.compile(r'(?:0|[1-9][0-9]{0,5})(?:\.(?:0|[1-9][0-9]{0,5})){2}')
FILE_NAME = re.compile(r'[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*')


class MarketError(Exception):
    pass


def read_file(path, limit):
    if path.resolve() != path:
        raise MarketError('invalid')
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise MarketError('invalid')
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise MarketError('invalid')
        return data


def version_key(version):
    return tuple(map(int, version.split('.')))


def load_catalog(root):
    try:
        raw = json.loads(read_file(root / 'catalog.json', 256 * 1024))
    except FileNotFoundError:
        return []
    skills = raw['skills']
    if raw['format'] != 1 or not isinstance(skills, list) or len(skills) > 100:
        raise MarketError('invalid')
    ids = set()
    for item in skills:
        key, version, name, desc = (item[k] for k in ('id', 'version', 'name', 'description'))
        agents, files = item['agents'], item['files']
        if (not SKILL_ID.fullmatch(key) or key in ids or not VERSION.fullmatch(version)
                or not isinstance(name, str) or not 0 < len(name) <= 80
                or not isinstance(desc, str) or len(desc) > 320
                or not isinstance(agents, list) or not agents or any(a not in AGENTS for a in agents)
                or not isinstance(files, dict) or not 0 < len(files) <= 128 or 'SKILL.md' not in files):
            raise MarketError('invalid')
        if any(not FILE_NAME.fullmatch(p) or len(p) > 256 or not re.fullmatch(r'[0-9a-f]{64}', sha)
               for p, sha in files.items()):
            raise MarketError('invalid')
        ids.add(key)
    return skills


def exists(path):
    return os.path.lexists(path)


def symlink_to(path, target):
    return path.is_symlink() and os.readlink(path) == str(target)


class Marketplace:
    def __init__(self, root, home):
        self.root = root
        self.home = home
        self.store = self.under_home(home / '.local/share/work-all/marketplace')

    def under_home(self, path):
        try:
            path.resolve().relative_to(self.home)
        except (ValueError, RuntimeError):
            raise MarketError('location') from None
        return path

    def paths(self, item, agent):
        key = item['id']
        if agent == 'claude':
            config = Path(os.environ.get('CLAUDE_CONFIG_DIR') or self.home / '.claude').expanduser()
            if not config.is_absolute():
                raise MarketError('location')
            dest = self.under_home(config / 'skills') / key
            legacy = config / 'commands' / (key + '.md')
        else:
            dest = self.under_home(self.home / '.agents/skills') / key
            config = Path(os.environ.get('CODEX_HOME') or self.home / '.codex').expanduser()
            legacy = config / 'skills' / key
        return dest, self.under_home(self.store / agent / key), legacy

    def state(self, item, agent):
        try:
            dest, base, legacy = self.paths(item, agent)
        except MarketError:
            return {'status': 'unavailable'}
        current = base / 'current'
        if not exists(dest):
            return {'status': 'custom' if exists(legacy) else 'available'}
        if symlink_to(dest, current) and current.is_symlink():
            link = Path(os.readlink(current))
            version = link.parts[0] if len(link.parts) == 2 else ''
            if VERSION.fullmatch(version) and link.name == item['id'] and (current / 'SKILL.md').is_file():
                status = 'update' if version_key(version) < version_key(item['version']) else 'installed'
                return {'status': status, 'version': version}
        return {'status': 'custom'}

    def list(self, skills):
        rows = []
        for item in skills:
            row = {k: item[k] for k in ('id', 'name', 'description', 'version')}
            row['agents'] = {agent: self.state(item, agent) for agent in item['agents']}
            rows.append(row)
        return {'skills': rows}

    def install(self, item, agent):
        dest, base, _ = self.paths(item, agent)
        self.store.mkdir(parents=True, exist_ok=True)
        lock = self.store / '.lock'
        fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        with os.fdopen(fd, 'rb+') as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise MarketError('location')
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
            state = self.state(item, agent)['status']
            if state == 'installed':
                return
            if state not in ('available', 'update'):
                raise MarketError('custom' if state == 'custom' else 'location')
            key, version = item['id'], item['version']
            base.mkdir(parents=True, exist_ok=True)
            directory = base / version
            source = self.root / key / version
            with tempfile.TemporaryDirectory(prefix='.install-', dir=base) as tmp:
                staged = Path(tmp) / version / key
                remaining = 32 * 1024 * 1024
                for relative, sha in item['files'].items():
                    data = read_file(source / relative, min(remaining, 8 * 1024 * 1024))
                    if hashlib.sha256(data).hexdigest() != sha:
                        raise MarketError('invalid')
                    remaining -= len(data)
                    if exists(directory):
                        existing = directory / key / relative
                        if read_file(existing, len(data)) != data:
                            raise MarketError('custom')
                    else:
                        file = staged / relative
                        file.parent.mkdir(parents=True, exist_ok=True)
                        file.write_bytes(data)
                if not exists(directory):
                    staged.parent.rename(directory)
                pointer = Path(tmp) / 'current'
                pointer.symlink_to(Path(version) / key)
                pointer.replace(base / 'current')
                if state == 'available':
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    try:
                        dest.symlink_to(base / 'current')
                    except FileExistsError:
                        raise MarketError('custom') from None


def main(args):
    root = Path(args[0])
    market = Marketplace(root, Path.home().resolve())
    skills = load_catalog(root)
    if args[1] == 'install':
        key, agent, version = args[2:]
        item = next((s for s in skills if s['id'] == key and agent in s['agents']), None)
        if item is None or item['version'] != version:
            raise MarketError('changed')
        market.install(item, agent)
    return market.list(skills)


if __name__ == '__main__':
    try:
        result = main(sys.argv[1:])
    except MarketError as error:
        result = {'error': str(error)}
    except (OSError, TypeError, ValueError, KeyError, AttributeError, RuntimeError):
        result = {'error': 'unavailable'}
    print('WA_SKILLS=' + json.dumps(result))
