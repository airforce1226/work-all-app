'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { execFileSync } = require('child_process');
const { notificationTarget } = require('../renderer/common');

const tree = [
  { session: 'repo-deploy', windows: [{ index: 2, activePane: '%19', agents: [] }] },
  { session: 'repo-ai', windows: [{ index: 1, activePane: '%401', agents: [
    { pane: '%401', kind: 'claude' }, { pane: '%402', kind: 'claude' }, { pane: '%406', kind: 'codex' },
  ] }] },
];

test('notification clicks select the sender pane instead of the active pane or an outdated project label', () => {
  assert.deepEqual(notificationTarget(tree, { session: 'repo-ai', window: 1, pane: '%402', app: 'Claude' }),
    { session: 'repo-ai', window: 1, pane: '%402' });
  assert.deepEqual(notificationTarget(tree, { session: 'repo-deploy', window: 2, pane: '%406', app: 'Codex' }),
    { session: 'repo-ai', window: 1, pane: '%406' });
  assert.equal(notificationTarget(tree, { session: 'repo-deploy', window: 2, pane: '%19', app: 'Codex' }), null,
    'the stale inherited pane now runs a shell: never open repo-deploy');
  assert.equal(notificationTarget(tree, { session: 'repo-ai', window: 1, pane: '%999', app: 'Claude' }), null);
  assert.equal(notificationTarget(tree, { session: 'repo-ai', window: 1, pane: '%406', app: 'Claude' }), null,
    'an old Claude notification must not select a Codex that replaced it');
});

test('legacy notifications stay within their own project and never replace a missing indexed window', () => {
  assert.deepEqual(notificationTarget(tree, { session: 'repo-ai', app: 'Claude' }),
    { session: 'repo-ai', window: 1, pane: null });
  assert.equal(notificationTarget(tree, { session: 'repo-ai', window: 3, app: 'Claude' }), null);
  assert.equal(notificationTarget(tree, { session: 'gone', app: 'Claude' }), null);
});

test('the server hook rejects a detached agent server\'s stale TMUX_PANE and follows real process ancestry', () => {
  const script = String.raw`
import importlib.util, json, os, sys
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('toast_log', sys.argv[1])
hook = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hook)
def target(rows, cwd):
    with patch.object(hook.subprocess, 'run') as run:
        run.return_value.stdout = rows
        return hook.notification_target(cwd)
with patch.dict(os.environ, {'HOME': '/h', 'TMUX_PANE': '%19'}):
    stale = 'repo-deploy\t2\t%19\t999999999\t/h/project/repo-deploy\n'
    own = f'repo-ai\t1\t%406\t{os.getpid()}\t/h/project/repo-ai\n'
    assert target(stale + own, '/h/project/repo-ai') == ('repo-ai', '1', '%406')
    assert target(stale, '/h/project/repo-ai') == ('repo-ai', '', '')
    assert target(stale, '/h/project/repo-ai/backend') == ('repo-ai', '', '')
    assert target(stale, '/h/project/work-all') == ('work-all', '', '')
    grouped = own.replace('repo-ai\t', 'repo-ai__wa0123abcd\t')
    assert target(stale + grouped + own, '/h/project/repo-ai') == ('repo-ai', '1', '%406')
    with patch.object(hook.subprocess, 'run') as run:
        run.return_value.stdout = stale
        assert hook.session_label('/h/project/repo-ai', kind='s') == 'repo-ai'
print('ok')
`;
  const hook = path.join(__dirname, '..', '..', 'server', 'toast-log.py');
  assert.equal(execFileSync('python3', ['-c', script, hook], { encoding: 'utf8' }).trim(), 'ok');
});
