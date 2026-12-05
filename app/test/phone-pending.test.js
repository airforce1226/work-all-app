// 답할 것 (lib/phone.js pending): the Claude panes waiting on the person, from the tree and one capture of all of them;
// the 'pending' op with its hash; main.js wiring.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rmTree = require('./rmtree');
const P = require('../lib/phone');
const fx = require('./menu-fixtures');

const PERM = fx.find((f) => f.name === 'permission prompt');
const ASK = fx.find((f) => f.name === 'AskUserQuestion');
const IDLE = fx.find((f) => f.name === 'no menu: the input box');
const menuView = (m) => ({ title: m.title, question: m.question, options: m.options, multi: m.multi });

const claude = (pane, status = null, statusAt = null) => ({ kind: 'claude', pane, status, statusAt });
const tree = () => [
  { name: 'alpha', session: 'alpha', windows: [
    // Two Claudes: the second asks (named), the first one's record says waiting.
    { index: 1, name: 'api', agents: [claude('%1', 'waiting', 3000), claude('%2', 'idle')], awaiting: { app: 'Claude', event: 'prompt', at: 2000, pane: '%2' } },
    // A finished turn: not asked.
    { index: 2, name: 'web', agents: [claude('%3', 'idle')], awaiting: { app: 'Claude', event: 'stop', at: 1000, pane: '%3' } },
    // Nothing waits.
    { index: 3, name: 'doc', agents: [claude('%4', 'busy')], awaiting: null },
  ] },
  { name: 'beta', session: 'beta', windows: [
    // A question hook named it, no menu on screen.
    { index: 0, name: 'main', agents: [claude('%7', 'idle'), { kind: 'codex', pane: '%8' }], awaiting: { app: 'Claude', event: 'prompt', at: 500, pane: '%7' } },
    // A Codex asks: not a Claude.
    { index: 1, name: 'cx', agents: [{ kind: 'codex', pane: '%9' }], awaiting: { app: 'Codex', event: 'prompt', at: 100, pane: '%9' } },
  ] },
];

// A run that answers as the real script would, from the screens given (a pane not in it: gone).
const fakeRun = (screens, calls) => async (script) => {
  calls.push(script);
  const nonce = /WA_PANE_([0-9a-f]+) /.exec(script)[1];
  const panes = /for p in ([^;]*);/.exec(script)[1].split(' ');
  return panes.map((p) => `WA_PANE_${nonce} ${p}\n${p in screens ? screens[p] : 'WA_NOPANE'}`).join('\n') + '\n';
};

test('pendingPanes: asking and waiting Claudes, labelled by their place in the window; stops, idle and Codex left out', () => {
  const c = P.pendingPanes(tree());
  assert.deepStrictEqual(c.map((x) => [x.pane, x.label, x.at, x.asks]), [['%1', 'Claude 1', 3000, false], ['%2', 'Claude 2', 2000, true], ['%7', 'Claude 1', 500, true]]);
  assert.deepStrictEqual(c[1], { session: 'alpha', window: 1, pane: '%2', project: 'alpha', name: 'api', label: 'Claude 2', at: 2000, asks: true });
  // A hook that names no pane stands for every Claude of the window, but only one with a menu shows.
  const t = [{ name: 'a', session: 'a', windows: [{ index: 0, name: 'w', agents: [claude('%1'), claude('%2')], awaiting: { app: 'Claude', event: null, at: 9, pane: null } }] }];
  assert.deepStrictEqual(P.pendingPanes(t).map((x) => [x.pane, x.asks]), [['%1', false], ['%2', false]]);
  // A question that went on to work since is not shown without a menu.
  t[0].windows[0] = { index: 0, name: 'w', agents: [claude('%1', 'busy', 20)], awaiting: { app: 'Claude', event: 'prompt', at: 9, pane: '%1' } };
  assert.strictEqual(P.pendingPanes(t)[0].asks, false);
  assert.deepStrictEqual(P.pendingPanes(null), []);
  // A pane the person named (이 AI 이름 바꾸기): its card says that name.
  const named = tree();
  named[0].windows[0].agents[1] = { ...named[0].windows[0].agents[1], name: '리뷰 담당' };
  assert.deepStrictEqual(P.pendingPanes(named).map((x) => x.label), ['Claude 1', '리뷰 담당', 'Claude 1']);
});

test('pending: menus found, a question without one as menu null, stops excluded, oldest first, one run for all panes', async () => {
  const calls = [];
  const list = await P.pending(tree(), fakeRun({ '%1': PERM.screen, '%2': ASK.screen, '%7': IDLE.screen }, calls));
  assert.strictEqual(calls.length, 1, 'one run');
  assert.match(calls[0], /^for p in %1 %2 %7; do /);
  assert.deepStrictEqual(list, [
    { session: 'beta', window: 0, pane: '%7', project: 'beta', name: 'main', label: 'Claude 1', at: 500, menu: null },
    { session: 'alpha', window: 1, pane: '%2', project: 'alpha', name: 'api', label: 'Claude 2', at: 2000, menu: menuView(ASK.menu) },
    { session: 'alpha', window: 1, pane: '%1', project: 'alpha', name: 'api', label: 'Claude 1', at: 3000, menu: menuView(PERM.menu) },
  ]);
  // A waiting record without a menu on screen, and a pane gone: left out.
  assert.deepStrictEqual((await P.pending(tree(), fakeRun({ '%1': IDLE.screen, '%2': ASK.screen }, []))).map((x) => x.pane), ['%2']);
  // Nothing waits: no run at all.
  const none = [];
  assert.deepStrictEqual(await P.pending([{ name: 'a', session: 'a', windows: [{ index: 0, name: 'w', agents: [claude('%1', 'idle')], awaiting: null }] }], fakeRun({}, none)), []);
  assert.strictEqual(none.length, 0);
});

test('pendingCaptures: a marker needs the nonce, so a screen cannot fake one; the end of each screen kept', () => {
  const out = ['WA_PANE_ab12 %1', 'line', 'WA_PANE_ffff %9', 'fake', 'WA_PANE_ab12 %2', 'WA_NOPANE', 'WA_PANE_ab12 %3', ...Array.from({ length: 100 }, (_, i) => `l${i}`), ''].join('\n');
  const caps = P.pendingCaptures(out, 'ab12');
  assert.deepStrictEqual([...caps.keys()], ['%1', '%3']);
  assert.strictEqual(caps.get('%1'), 'line\nWA_PANE_ffff %9\nfake');
  assert.strictEqual(caps.get('%3').split('\n').length, 80);
  assert.ok(caps.get('%3').endsWith('l99'));
  assert.doesNotMatch(P.pendingScript(['%1', "x'; rm -rf ~", '%2'], 'ab12'), /rm/, 'only pane ids');
});

test('pendingScript: one shell loop over a fake tmux, parsed back pane by pane', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pending-'));
  try {
    fs.writeFileSync(path.join(dir, 'tmux'), '#!/bin/sh\n# capture-pane -p -J -t PANE -S -80\ncase "$5" in %1) printf "one\\nscreen\\n";; %2) echo two;; *) exit 1;; esac\n', { mode: 0o755 });
    const out = execFileSync('sh', ['-c', P.pendingScript(['%1', '%5', '%2'], 'c0ffee')], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } }).toString();
    assert.deepStrictEqual([...P.pendingCaptures(out, 'c0ffee')], [['%1', 'one\nscreen'], ['%2', 'two']]);
  } finally {
    rmTree(dir);
  }
});

test('main.js: the phone link gets pending, built from last.tree through one control run', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /new PhoneLink\(\{[^}]*pending: phonePending/);
  assert.match(src, /function phonePending\(\) \{\n  tmuxOnly\(\);\n  return require\('\.\/lib\/phone'\)\.pending\(last\.tree \|\| \[\], async \(script\) => \(await hub\.control\.run\(script, 15000\)\)\.out\);/);
});
