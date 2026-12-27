'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createServer, catalogue } = require('../src/server.cjs');
const { profiles } = require('../skill-tools.json');
const { createSession, jobs } = require('../src/session.cjs');
const info = { name: 'local-test', version: '1.0.0' };
const entry = path.resolve(__dirname, '../src/server.cjs');

test('stdio initialize and list 42 tools without opening Electron', async t => {
  const client = new Client(info);
  const env = { ...process.env };
  delete env.OPENSKY_SKILLS;
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env,
    cwd: path.dirname(process.execPath) });
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(client.getServerVersion().name, 'opensky-home');
  await client.ping();
  const { tools } = await client.listTools();
  assert.equal(tools.length, 42);
  const call = (name, args = {}) => client.callTool({ name: 'opensky_' + name, arguments: args });
  const result = (await call('capabilities')).structuredContent;
  assert.equal(result.runtime, 'idle');
  assert.deepEqual(result.features, tools.map(t => t.name));
  assert.equal((await call('scope', { action: 'current' })).structuredContent.state, 'unbound');
  assert.equal((await call('cancel', { target: { current: true } })).structuredContent.released, true);
  assert.equal((await call('window_move', { windowRef: 'invalid', x: 0, y: 0 })).isError, true);
  assert.equal((await call('browser_open', { url: 'file:///tmp/test' })).isError, true);
  assert.equal((await call('capabilities', { consent: true })).isError, true);
  assert.equal((await call('not_real')).isError, true);
  assert.equal((await call('capabilities')).structuredContent.runtime, 'idle');
});

test('skill profiles restrict both MCP discovery and execution, preserve images', async t => {
  const [left, right] = InMemoryTransport.createLinkedPair();
  let calls = 0;
  const server = createServer({ filter: 'opensky-screen', bridge: {
    close() {},
    async call() {
      calls++;
      return { viewId: 'view_12345678', summary: 'ok', targets: [], complete: false,
        _image: { mimeType: 'image/jpeg', data: 'aW1n' } };
    },
  } });
  const client = new Client(info);
  t.after(() => client.close());
  await Promise.all([server.connect(left), client.connect(right)]);
  const { tools } = await client.listTools();
  assert.ok(!tools.some(t => t.name === 'opensky_click'));
  assert.equal((await client.callTool({ name: 'opensky_click', arguments: {
    viewId: 'view_12345678', at: { targetRef: 'ui_12345678' }, kind: 'single' } })).isError, true);
  assert.equal(calls, 0);
  const res = await client.callTool({ name: 'opensky_inspect', arguments: { windowRef: 'win_12345678', mode: 'describe' } });
  assert.equal(res.content[1].type, 'image');
  assert.equal(res.structuredContent._image, undefined);
  assert.equal(calls, 1);
  assert.throws(() => catalogue('nonexistent'));
});

test('all 11 skills resolve to shipped tools and together cover every tool', () => {
  assert.equal(Object.keys(profiles).length, 11);
  const union = new Set();
  for (const [id, profile] of Object.entries(profiles)) {
    const doc = fs.readFileSync(path.join(__dirname, '../skills', id, 'SKILL.md'), 'utf8');
    assert.ok(doc.includes('name: ' + id));
    const enabled = catalogue(id).map(t => t.name);
    for (const name of profile.tools) { union.add(name); assert.ok(enabled.includes(name), name); }
    for (const name of doc.match(/opensky_[a-z_]+/g) || []) assert.ok(enabled.includes(name), name);
  }
  assert.deepEqual([...union].sort(), catalogue().map(t => t.name).sort());
});

test('history is session-local, bounded and drops old evidence', () => {
  const log = jobs();
  const first = log.job('unknown', 'a'.repeat(2000));
  assert.equal(log.get(first.jobId).evidence.length, 1600);
  assert.throws(() => jobs().get(first.jobId));
  for (let i = 0; i < 100; i++) log.job('verified', '', 1);
  assert.throws(() => log.get(first.jobId));
});

function mockSession() {
  const host = {};
  const log = [];
  const api = { state: () => ({}), windowOnly: { clear() {} }, stop: () => host.stopped(),
    beginInput() { log.push('begin'); }, endInput() { log.push('end'); } };
  let started;
  const pending = new Promise(resolve => { started = resolve; });
  const fake = {
    windows: { assertForeground: async () => {}, createWindows: () => async (_, args, signal) => {
      started();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('cancelled'))));
    } },
    desktop: () => ({ clear() {}, checkView: async viewId => { assert.equal(viewId, 'view_valid000'); } }),
    flows: ctx => async () => ctx.job('awaiting_user', '사용자 확인'),
  };
  const session = createSession(api, host, async () => true, fake);
  return { call: (name, args = {}) => session.dispatch('opensky_' + name, args, new AbortController().signal), log, pending };
}

test('cancel interrupts an active request, releases ownership and does not retry', async () => {
  const { call, log, pending } = mockSession();
  const active = call('window_list');
  await pending;
  await assert.rejects(call('window_list'), /진행 중/);
  assert.equal((await call('cancel', { target: { current: true } })).released, true);
  await assert.rejects(active, /cancelled/);
  assert.deepEqual(log, ['begin', 'end']);
  assert.equal((await call('scope', { action: 'current' })).state, 'unbound');
  await assert.rejects(call('inspect'), /먼저 선택/);
});

test('manual handoff requires current evidence and cannot replay after completion', async () => {
  const { call } = mockSession();
  const { jobId } = await call('save_workflow');
  await assert.rejects(call('resume', { jobId, viewId: 'old' }));
  assert.equal((await call('status', { jobId })).state, 'awaiting_user');
  const args = { jobId, viewId: 'view_valid000' };
  assert.equal((await call('resume', args)).state, 'verified');
  await assert.rejects(call('resume', args));
  assert.equal((await call('cancel', { target: { jobId } })).state, 'already_finished');
});
