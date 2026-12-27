'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createFlows, tools } = require('../src/flows.cjs');
const { workflow, isWorkflow } = require('../upstream/app/workflows.js');
const { WorkflowLesson } = require('../upstream/app/workflow-learning.js');
const { LocalCommands } = require('../upstream/app/commands.js');
const { browserCommand } = require('../upstream/app/browser-commands.js');

// Exercise the real parser, binding, data store and replay boundary in a
// disposable folder. All UI, app focus, desktop input and browser calls are fakes.
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'opensky-flow-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'workflows.json');
  const data = workflows => fs.writeFileSync(file, JSON.stringify(workflows));
  const events = [];
  const state = { configured: true, provider: 'test', epoch: 0, barReady: true, windowOnly: false };
  const target = { mode: 'display', scope: 'scope_local123', windowRef: 'window_active123' };
  let request, identity;
  const api = {
    state: () => ({ ...state }), directory, browserCommand,
    localStep: text => new LocalCommands().match(text),
    show: async options => events.push(['show', options]),
    ui: (...args) => events.push(args),
    stop() {
      events.push(['stop']);
      state.busy = state.voice = false;
      state.epoch++;
    },
    forgetLesson: () => { state.lesson = undefined; },
    manageLearning(text) {
      if (text.startsWith('learn workflow ')) state.lesson = new WorkflowLesson(text.split(' ')[2]);
      if (text === 'review workflow' && state.lesson.draft()) {
        events.push(['editor', state.lesson.draft()]);
        state.lesson = { editor: 1 };
      }
    },
    setRequest(text, readOnly) {
      request = { text, readOnly };
      const original = request;
      return Object.assign(() => { request = null; }, { current: () => request === original });
    },
    async run(text) {
      events.push(['request', request]);
      state.epoch++;
      if (isWorkflow(text)) {
        await workflow(text, {
          directory, guard: { signal: new AbortController().signal },
          run: async steps => events.push(['replay', steps]),
        });
      }
      globalThis.__openskyFlowEnd(request.readOnly ? 'reply' : 'done', 'never expose a native reply');
    },
    browser: {
      identity: () => identity,
      isOpen: () => !!identity,
      close: () => { identity = undefined; },
    },
    async runBrowser(command) {
      state.epoch++;
      events.push(['browser', command]);
      if (command.action === 'open') identity = {};
      await Promise.resolve();
      globalThis.__openskyFlowEnd('done');
    },
  };
  const config = {
    approve: () => true,
    scope: () => ({ ...target }),
    view: id => { assert.equal(id, 'view_fresh123'); },
  };
  const invoke = createFlows({
    api, scope: async () => config.scope(),
    checkView: async view => config.view(view),
    assertForeground: async scope => assert.equal(scope.windowRef, target.windowRef),
    job: (state, evidence) => ({ state, jobId: 'job_test_' + events.push(['job', state, evidence]) }),
    confirm: async (...args) => config.approve(...args),
  });
  const call = (name, args = {}, signal = new AbortController().signal) => invoke('opensky_' + name, args, signal);
  return { call, api, state, target, events, config, data, file };
}

test('workflow catalog paginates, handles legacy and v2, omits invalid templates', async t => {
  const { data, call } = fixture(t);
  const entries = Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['n' + i, ['scroll down']]));
  data({ ...entries, bad: ['type literal'], query: { version: 2, steps: ['expect checked Foo', 'type {{term}}'] } });
  const { items, nextCursor } = await call('list_workflows');
  assert.equal(items.length, 32);
  const second = await call('list_workflows', { cursor: nextCursor });
  assert.equal(second.items.length, 1);
  assert.deepEqual(second.items[0].fields, ['term']);
  assert.equal(second.items[0].steps, 2);
  assert.ok(!JSON.stringify(second).includes('Foo'));
  await assert.rejects(call('list_workflows', { cursor: 'invalid' }));
});

test('workflow uses native binding for literal inputs and a one-use plan', async t => {
  const { data, call, events } = fixture(t);
  data({ query: ['type {{term}}', 'wait'] });
  const { items: [item] } = await call('list_workflows');
  const args = { ...item, viewId: 'view_fresh123', inputs: { term: 'delete workflow query' } };
  await assert.rejects(call('prepare_workflow', { ...args, inputs: { other: 'x' } }));
  await assert.rejects(call('prepare_workflow', { ...args, inputs: { term: 'password' } }));
  const prepared = await call('prepare_workflow', args);
  assert.ok(!prepared.preview.includes('delete'));
  assert.equal(events.length, 0);
  const first = await call('run', { planId: prepared.planId });
  assert.equal(first.state, 'verified');
  assert.deepEqual(await call('run', { planId: prepared.planId }), first);
  assert.deepEqual(events.filter(e => e[0] === 'replay'),
    [['replay', [{ action: 'type', text: 'delete workflow query' }, { action: 'wait' }]]]);
  assert.equal(globalThis.__openskyCheckReplay, undefined);
});

test('refuses workflow swaps after validation, before the actual native replay', async t => {
  const { data, call, events, api } = fixture(t);
  data({ one: ['scroll down'] });
  const { items: [item] } = await call('list_workflows');
  const plan = await call('prepare_workflow', { ...item, viewId: 'view_fresh123', inputs: {} });
  const run = api.run;
  api.run = text => { data({ one: ['scroll up'] }); return run(text); };
  await assert.rejects(call('run', plan), /변경/);
  await assert.rejects(call('run', plan));
  assert.ok(!events.some(e => e[0] === 'replay'));
  assert.equal(globalThis.__openskyCheckReplay, undefined);
  assert.equal(globalThis.__openskyFlowEnd, undefined);
});

test('delete needs local consent and the current revision', async t => {
  const { data, call, config } = fixture(t);
  data({ test: ['press tab'] });
  const { items: [item] } = await call('list_workflows');
  config.approve = () => false;
  assert.equal((await call('delete_workflow', item)).state, 'cancelled');
  config.approve = () => { data({ test: ['scroll up'] }); return true; };
  await assert.rejects(call('delete_workflow', item));
  config.approve = () => true;
  const current = (await call('list_workflows')).items[0];
  assert.equal((await call('delete_workflow', current)).state, 'verified');
  assert.deepEqual(await call('list_workflows'), { items: [] });
});

test('compose opens the native save-only editor and keeps user input local', async t => {
  const { call, events, file } = fixture(t);
  const request = { kind: 'compose', workflowId: 'my-job', steps: ['type {{term}}'] };
  const { draftId, state } = await call('learn_workflow', { request });
  assert.equal(state, 'review');
  assert.ok(events.some(([k, text]) => k === 'editor' && text === 'save workflow my-job ["type {{term}}"]'));
  assert.equal((await call('save_workflow', { draftId })).state, 'awaiting_user');
  assert.ok(!fs.existsSync(file));
  await call('learn_workflow', { request: { kind: 'discard', draftId } });
  await assert.rejects(call('save_workflow', { draftId }));
});

test('learning tracks a specific native lesson and templates recorded text', async t => {
  const { call, state, events } = fixture(t);
  const { draftId } = await call('learn_workflow', { request: { kind: 'learn', workflowId: 'example' } });
  state.lesson.add([{ action: 'type', text: 'sensitive' }]);
  const answer = await call('learn_workflow', { request: { kind: 'review', draftId } });
  assert.equal(answer.steps, 1);
  assert.ok(!JSON.stringify(events).includes('sensitive'));
  state.lesson = { editor: 2 };
  await assert.rejects(call('learn_workflow', { request: { kind: 'discard', draftId } }));
});

test('browser permits only an approved isolated window and a named control', async t => {
  const { call, api, events, config } = fixture(t);
  await assert.rejects(call('browser_open', { url: 'file:///local' }));
  await assert.rejects(call('browser_open', { url: 'https://u:p@example.org' }));
  await assert.rejects(call('browser_open', { url: 'https://example.org/?access_token=redacted' }));
  const { browserId, origin } = await call('browser_open', { url: 'https://example.org/path' });
  assert.equal(origin, 'https://example.org');
  const action = { kind: 'select', group: 'Details', name: 'Size', option: 'Large' };
  await assert.rejects(call('browser_action', { browserId, action: { kind: 'click', name: 'Password' } }));
  assert.equal((await call('browser_action', { browserId, action })).state, 'verified');
  assert.deepEqual(events[1], ['browser', { action: 'select', scope: 'Details', name: 'Size', text: 'Large' }]);
  config.approve = () => false;
  assert.equal((await call('browser_close', { browserId })).state, 'blocked');
  api.browser.identity = () => ({});
  await assert.rejects(call('browser_action', { browserId, action }));
  assert.equal((await call('browser_close', { browserId })).state, 'stale');
});

test('assist keeps questions read-only, prevents routing a workflow or AI task as a shortcut', async t => {
  const { call, events, target, config } = fixture(t);
  const ask = { mode: 'ask', text: 'What is shown?', scope: target.scope };
  await assert.rejects(call('assist', { ...ask, text: 'delete workflow foo', mode: 'act' }));
  await assert.rejects(call('assist', { ...ask, mode: 'builtin_only' }));
  const response = await call('assist', ask);
  assert.equal(response.state, 'verified');
  assert.equal(events[0][1].readOnly, true);
  assert.ok(!JSON.stringify(events).includes('never expose'));
  config.approve = () => false;
  assert.equal((await call('assist', { ...ask, mode: 'act' })).state, 'cancelled');
  assert.equal(events.filter(e => e[0] === 'request').length, 1);
});

test('cancellation stops active native work and releases the observer', async t => {
  const { call, api, state, target, events } = fixture(t);
  const controller = new AbortController();
  api.run = async () => {
    state.busy = true;
    setImmediate(() => controller.abort());
  };
  const args = { mode: 'act', scope: target.scope, text: 'Show me this window' };
  await assert.rejects(call('assist', args, controller.signal), { name: 'AbortError' });
  assert.deepEqual(events, [['stop']]);
  assert.equal(globalThis.__openskyFlowEnd, undefined);
});

test('read-only mode lasts through the complete asynchronous provider turn', async t => {
  const { call, api, state, target } = fixture(t);
  let protectedRequest = false;
  api.setRequest = (_, readOnly) => {
    protectedRequest = readOnly;
    return () => { protectedRequest = false; };
  };
  api.run = async () => {
    state.busy = true;
    globalThis.__openskyFlowEnd('notice');
    setImmediate(() => {
      assert.equal(protectedRequest, true);
      state.busy = false;
      globalThis.__openskyFlowEnd('reply');
    });
  };
  const result = await call('assist', { mode: 'ask', scope: target.scope, text: 'What is on screen?' });
  assert.equal(result.state, 'verified');
  assert.equal(protectedRequest, false);
});

test('voice handoff never starts recording, record refuses a stale scope or window-only target', async t => {
  const { call, events, state, target } = fixture(t);
  assert.equal((await call('voice', { action: 'request_local' })).state, 'awaiting_user');
  assert.deepEqual(events.slice(0, 2), [['show', { listen: false }], ['open', 'voice']]);
  assert.ok(!events.some(e => e[0] === 'listen'));
  state.voice = true;
  await call('voice', { action: 'stop' });
  assert.equal(state.voice, false);
  const args = { scope: target.scope, seconds: 3 };
  await assert.rejects(call('record', { ...args, scope: 'scope_stale' }));
  await assert.rejects(call('record', { ...args, seconds: 17 }));
  assert.equal((await call('record', args)).state, 'verified');
  target.mode = 'window';
  state.windowOnly = state.pinned = true;
  await assert.rejects(call('record', args));
});

test('schema overrides describe only supported inputs', () => {
  const schema = name => tools.find(x => x.name === 'opensky_' + name).inputSchema;
  assert.deepEqual(schema('assist').required, ['scope', 'mode', 'text']);
  assert.equal(schema('prepare_workflow').properties.inputs.additionalProperties.type, 'string');
  assert.equal(schema('learn_workflow').properties.request.oneOf[1].required.includes('steps'), true);
});
