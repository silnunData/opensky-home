'use strict';
const { createBridge } = require('../src/bridge.cjs');
const assert = require('node:assert/strict');
async function smoke() {
  const app = createBridge({ smoke: true });
  try {
    const state = await app.call('opensky_capabilities', {});
    assert.equal(state.runtime, 'connected');
    assert.equal(state.listening, false);
    assert.equal(state.sharing, false);
    assert.equal(state.scopeMode, 'none');
    assert.deepEqual(await app.call('opensky_scope', { action: 'current' }), { state: 'unbound' });
    assert.deepEqual(await app.call('opensky_list_workflows', {}), { items: [] });
    await assert.rejects(app.call('opensky_window_list', {}), /허용하지/);
    const result = await app.call('opensky_diagnose', { check: 'all' });
    assert.equal(result.checks.length, 6);
    console.log('Electron · OpenSky ready, six diagnostics, no scope, mic or screen stream.');
  } finally { await app.close(); }
}
smoke().catch(e => { console.error(e); process.exitCode = 1; });
