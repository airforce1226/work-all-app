'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const agentModels = require('../lib/agent-models');
const { Hub } = require('../lib/hub');

test('the model catalog filters command arguments and keeps only recognized effort values', () => {
  const data = { stamp: '1:2:3', models: [
    { id: 'test/model-1', label: 'Test model', levels: ['low', 'high', 'max', 'bogus'], default: 'high' },
    { id: 'unsafe\ninput', label: 'Bad' },
  ] };
  assert.deepEqual(agentModels.result('WA_MODELS=' + JSON.stringify(data)), {
    stamp: '1:2:3', models: [{ id: 'test/model-1', label: 'Test model', levels: ['low', 'high', 'max'], default: 'high' }],
  });
  assert.equal(agentModels.result('WA_MODELS=null'), null);
  assert.throws(() => agentModels.command('catalog', '/dev/pts/7', '%0', 'codex', { folder: '../.codex' }));
  assert.throws(() => agentModels.command('apply', '/dev/pts/7', '%0', 'codex', { stamp: '1:2:3', model: 'id\nEnter' }));
});

test('applying from the side list is bound to the same account, pane, current model and supported effort', async () => {
  const agent = { pane: '%0', kind: 'codex', folder: '.codex-team', login: 'person@example.org', model: 'test-model', effort: 'high' };
  const ctx = {
    client: () => ({ session: 'project', window: 2 }),
    clientTty: async () => '/dev/pts/7',
    agentModelChoices: new Map(),
    agents: new Map([['project\t2', [agent]]]),
    readAgentsSoon() {},
    refresh: async () => {},
    control: { run: async (script) => {
      ctx.scripts.push(script);
      return { code: 0, out: 'WA_MODELS=' + JSON.stringify(ctx.scripts.length === 1
        ? { stamp: '4:5:6', models: [{ id: 'test-model', label: 'Test model', levels: ['low', 'high'] }] }
        : { applied: true }) };
    } },
    scripts: [],
  };
  const list = await Hub.prototype.agentModelList.call(ctx, 'tmux', '%0', 'codex');
  assert.equal(list.current, 'test-model');
  assert.match(ctx.scripts[0], /\.codex-team/);
  const choose = (token, level) => Hub.prototype.applyAgentModel.call(ctx, 'tmux', token, 'test-model', level, false);
  assert.equal(await choose('stale', 'low'), false);
  assert.equal(await choose(list.token, 'max'), false);
  agent.model = 'other';
  assert.equal(await choose(list.token, 'low'), false);
  agent.model = 'test-model';
  agent.provider = 'ai-flow';
  assert.equal(await choose(list.token, 'low'), false);
  assert.equal(await Hub.prototype.agentModelList.call(ctx, 'tmux', '%0', 'codex'), null);
  delete agent.provider;
  assert.equal(await choose(list.token, 'low'), true);
  assert.equal(await choose(list.token, 'low'), false);
  assert.match(ctx.scripts[1], /"stamp":"4:5:6","model":null/);
});

test('AI Flow effort is scoped to the running pane, provider and model, without exposing model changes', async () => {
  const agent = { pane: '%1', kind: 'claude', folder: '', login: 'unknown', provider: 'ai-flow', model: 'flow/sonnet', effort: 'high' };
  const client = { session: 'project', window: 2 };
  const scripts = [];
  const ctx = {
    client: () => client,
    clientTty: async () => '/dev/pts/7',
    agentModelChoices: new Map(),
    agents: new Map([['project\t2', [agent]]]),
    readAgentsSoon() {},
    refresh: async () => {},
    control: { run: async (script) => {
      scripts.push(script);
      return { code: 0, out: 'WA_MODELS=' + JSON.stringify(scripts.length === 1
        ? { stamp: '4:5:6', models: [{ id: 'flow/sonnet', label: 'Flow Sonnet', levels: ['low', 'high'] }] }
        : { applied: true }) };
    } },
  };
  assert.equal(await Hub.prototype.agentModelList.call(ctx, 'tmux', '%1', 'claude'), null);
  const data = await Hub.prototype.agentModelList.call(ctx, 'tmux', '%1', 'claude', true);
  assert.equal(data.current, 'flow/sonnet');
  assert.equal(data.effort, 'high');
  assert.match(scripts[0], /"flowModel":"flow\/sonnet"/);

  const choose = (level, changeModel = false) =>
    Hub.prototype.applyAgentModel.call(ctx, 'tmux', data.token, 'flow/sonnet', level, changeModel);
  assert.equal(await choose('low', true), false, 'switching requires a different model-scoped AI Flow token');
  assert.equal(await choose('max'), false, 'the CLI catalog does not offer it');
  agent.provider = undefined;
  assert.equal(await choose('low'), false, 'the active provider changed');
  agent.provider = 'ai-flow';
  client.window = 3;
  assert.equal(await choose('low'), false, 'the active window changed');
  client.window = 2;
  agent.model = 'another';
  assert.equal(await choose('low'), false, 'the scoped model changed');
  agent.model = 'flow/sonnet';
  assert.equal(await choose('low'), true);
  assert.match(scripts[1], /"model":null,"label":"Flow Sonnet","level":"low","flowModel":"flow\/sonnet"/);
  assert.equal(await choose('low'), false, 'the one-time choice was spent');
  assert.throws(() => agentModels.command('apply', '/dev/pts/7', '%1', 'claude', {
    flowModel: 'flow/sonnet', stamp: '4:5:6', model: 'different', level: 'high',
  }));
});
