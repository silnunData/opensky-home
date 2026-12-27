'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Ajv = require('ajv');
const { createDesktop } = require('../src/desktop.cjs');
const { Guard } = require('../upstream/app/controls/guard');
const { Numbers } = require('../upstream/app/controls/numbers');
const { validate } = require('../upstream/app/commands');
const tools = require('../src/base-tools.json');
const ajv = new Ajv({ strict: false });
const shot = 'data:image/jpeg;base64,YWJj';
const region = { x: 10, y: 20, w: 150, h: 90 };
const at = { point: { x: 100, y: 70 } };
const selection = { scope: 'scope_12345678', windowRef: 'win_12345678', pid: 12, hwnd: '50', mode: 'display' };

// Real upstream reference binding, Guard and Numbers. Only OS, media and the
// human approval UI are fakes; these tests never start Electron or send input.
function fixture(t, overrides = {}) {
  const bounds = { x: 0, y: 0, width: 1000, height: 1000 };
  const area = { id: 8, bounds, scaleFactor: 1, rotation: 0 };
  const records = [{ id: 'native-id', role: 'button', name: '저장', x: 10, y: 20, width: 180, height: 100 }];
  const state = {
    selected: { ...selection }, frame: shot, records, area, names: true,
    focus: { window: 'native-window', frame: bounds, field: { id: 'native-field', ...bounds, acceptsText: true } },
    approvals: [], calls: [], marks: [], captures: [], pressed: [], reviews: [],
    ...overrides,
  };
  const windowOnly = {
    get active() { return state.selected.mode === 'window'; },
    verify: async () => { if (state.unpinned) throw Error('unpinned'); },
    snapshot: async snapshot => snapshot?.window === state.focus.window,
  };
  const access = {
    close() {},
    focus: async () => structuredClone(state.focus),
    async run(method, arg) {
      if (method === 'snapshot') return { window: state.focus.window, controls: structuredClone(state.records) };
      if (method === 'matches') return !state.unmatched;
      if (method === 'press') {
        await arg.check();
        state.pressed.push(arg.control.id);
        return true;
      }
      throw Error('Unexpected method ' + method);
    },
  };
  const api = {
    validate, windowOnly,
    shared: () => area, reviewing: () => false, reviewCount: () => 0,
    frontNow: () => 50n, followScreen: async () => {}, capturesOff: () => !!state.disabled,
    namesShared: () => state.names, patchMatches: (a, b) => a === b,
    tr: text => text, mark: step => state.marks.push(step),
    clearOverlay: () => state.marks.splice(0),
    readWords: async () => ({ words: [
      { text: 'Safe', confidence: 0.90, flags: 2 },
      { text: '1234567', confidence: 0.90, flags: 2 },
      { text: 'Unclear', confidence: 0.11, flags: 2 },
    ] }),
    media: async kind => {
      state.captures.push(kind);
      return kind === 'zoom' ? { frame: state.frame, image: shot, region } : state.frame;
    },
  };
  const guard = api.guard = new Guard({
    scope: windowOnly, access, bounds: () => bounds, read: async () => state.frame,
    delay: async () => {}, patchMatches: api.patchMatches, reviewMode: () => 'all',
    approve: async proposal => {
      state.reviews.push(proposal);
      return !state.rejectReview && { clicks: 0, strokes: 0 };
    },
  });
  api.act = async ([step], local, check = () => {}) => {
    assert.notEqual(local, true);
    check();
    await guard.before(step, check);
    check();
    state.calls.push(step);
    if (step.action === 'move') guard.hovered = step;
    if (state.unverified) guard.unverified = true;
    if (step.action === 'copy_region') return 'Screenshot copied';
  };
  const numbers = api.numbers = new Numbers({
    guard, size: () => bounds, show: () => {}, hide: () => {}, click: step => api.act([step]),
  });
  api.navigate = command => numbers.run(command);
  const dispatch = createDesktop({
    api, scope: async () => ({ ...state.selected }),
    confirm: async (title, detail) => {
      state.approvals.push({ title, detail });
      state.duringConfirm?.();
      return !state.denied;
    },
    job: result => ({ jobId: 'job_12345678', state: result }),
  });
  const call = async (name, args, signal = new AbortController().signal) => {
    const tool = tools.find(t => t.name === 'opensky_' + name);
    assert.ok(ajv.validate(tool.inputSchema, args), ajv.errorsText());
    try {
      const response = await dispatch(tool.name, args, signal);
      const { _image, ...json } = response;
      assert.ok(ajv.validate(tool.outputSchema, json), ajv.errorsText());
      return response;
    } finally {
      guard.reset(numbers.active, { keepWarm: true });
    }
  };
  const inspect = (mode = 'controls', extra = {}) => call('inspect', {
    windowRef: selection.windowRef, mode, ...extra,
  });
  const button = async () => {
    const { viewId, targets } = await inspect();
    const { targetRef } = targets.find(t => t.role === 'button');
    return { viewId, at: { targetRef }, kind: 'single' };
  };
  t.after(() => { dispatch.clear(); numbers.clear(); });
  return { state, call, dispatch, inspect, button, numbers };
}

test('only approved labels, safe OCR lines or explicitly approved images leave the process', async t => {
  const { state, inspect } = fixture(t);
  const result = await inspect('controls', { name: '저장' });
  assert.equal(result.complete, true);
  assert.deepEqual(result.targets.map(t => t.label), ['저장']);
  assert.doesNotMatch(JSON.stringify(result), /native-|YWJj/);
  const text = await inspect('text');
  assert.match(text.summary, /Safe/);
  assert.doesNotMatch(text.summary, /Unclear|1234567/);
  assert.equal(text._image, undefined);
  state.names = false;
  assert.deepEqual((await inspect()).targets.map(t => t.role), ['textbox']);
  await assert.rejects(inspect('text'));
  await assert.rejects(inspect('controls', { name: '저장' }));
  assert.deepEqual((await inspect('describe'))._image, { mimeType: 'image/jpeg', data: 'YWJj' });
  const count = state.captures.length;
  state.denied = true;
  await assert.rejects(inspect('describe'));
  state.denied = false;
  state.disabled = true;
  await assert.rejects(inspect());
  assert.equal(state.captures.length, count);
});

test('zoom uses real one-shot bindings and enforces three crops, freshness and bounds', async t => {
  const { state, inspect, call } = fixture(t);
  const { viewId } = await inspect();
  await assert.rejects(call('zoom', { viewId, region: { ...region, x: 999 } }));
  for (const remaining of [2, 1, 0]) {
    const zoom = await call('zoom', { viewId, region });
    assert.equal(zoom.remaining, remaining);
    assert.equal(zoom._image.data, 'YWJj');
  }
  await assert.rejects(call('zoom', { viewId, region }));
  const next = await inspect();
  state.frame = 'data:image/jpeg;base64,YWJk';
  await assert.rejects(call('zoom', { viewId: next.viewId, region }));
});

test('highlights use normalized geometry without clicks, including reversed lines', async t => {
  const { state, button, call } = fixture(t);
  const { viewId, at } = await button();
  const draw = mark => call('highlight', { viewId, mark });
  await draw({ kind: 'box', targetRef: at.targetRef });
  assert.deepEqual(state.marks[0], { action: 'box', x: 10, y: 20, w: 180, h: 100 });
  await draw({ kind: 'label', at, text: '저장' });
  assert.equal(state.marks[1].text, '저장');
  await draw({ kind: 'line', from: { x: 20, y: 80 }, to: { x: 80, y: 20 } });
  assert.equal(state.marks[2].reverse, true);
  await draw({ kind: 'clear' });
  assert.deepEqual(state.marks, []);
  assert.deepEqual(state.calls, []);
});

test('verified clicks honor the original native target and cannot be replayed', async t => {
  const { state, button, call } = fixture(t);
  const step = await button();
  assert.equal((await call('click', step)).state, 'verified');
  assert.deepEqual(state.pressed, ['native-id']);
  assert.equal(state.reviews.length, 1);
  await assert.rejects(call('click', step));
  const replaced = await button();
  state.records[0].id = 'replaced';
  await assert.rejects(call('click', replaced));
  state.rejectReview = true;
  await assert.rejects(call('click', await button()));
  assert.deepEqual(state.pressed, ['native-id']);
});

test('invalid screen, scope, capture, user consent, or cancellation never sends input', async t => {
  const { state, button, call, dispatch } = fixture(t);
  const denied = await button();
  state.denied = true;
  assert.equal((await call('click', denied)).state, 'cancelled');
  state.denied = false;
  const changed = await button();
  state.area.scaleFactor++;
  await assert.rejects(call('click', changed));
  const disabled = await button();
  state.disabled = true;
  await assert.rejects(call('click', disabled));
  state.disabled = false;
  const controller = new AbortController();
  const stopped = await button();
  state.duringConfirm = () => controller.abort();
  await assert.rejects(call('click', stopped, controller.signal));
  state.duringConfirm = null;
  const other = await button();
  state.duringConfirm = () => { state.selected.hwnd = '51'; };
  await assert.rejects(call('click', other));
  state.duringConfirm = null;
  state.selected.hwnd = '50';
  const last = await button();
  dispatch.clear();
  await assert.rejects(call('click', last));
  assert.deepEqual(state.calls, []);
});

test('native badge IDs expire, are hidden explicitly and allow a single local approval', async t => {
  const { state, inspect, call, numbers } = fixture(t);
  const { viewId } = await inspect();
  const show = () => call('numbers', { viewId, action: 'show' });
  const pick = listId => call('choose_number', { listId, number: 1 });
  const first = await show();
  assert.equal(first.count, 1);
  await call('numbers', { viewId, action: 'hide' });
  await assert.rejects(pick(first.listId));
  const second = await show();
  numbers.expires = 0;
  await assert.rejects(pick(second.listId));
  const next = await inspect();
  const { listId } = await call('numbers', { viewId: next.viewId, action: 'show' });
  assert.equal((await pick(listId)).state, 'verified');
  assert.equal(state.reviews[0].item.number, 1);
  await assert.rejects(pick(listId));
  assert.equal(state.calls.length, 1);
});

test('wait detects one native match, unavailable state, missing name, and duplicates', async t => {
  const { state, inspect, call } = fixture(t);
  const { viewId } = await inspect();
  const expect = (name, state) => call('wait', { viewId, check: { kind: 'expect', name, ...(state && { state }) } });
  assert.equal((await expect('저장')).result, 'matched');
  assert.equal((await expect('저장', 'checked')).result, 'unknown');
  assert.equal((await expect('열기')).result, 'missing');
  state.records[0].role = 'checkbox';
  state.records[0].state = false;
  assert.equal((await expect('저장', 'unchecked')).result, 'matched');
  state.records.push({ ...state.records[0], id: 'other', x: 200 });
  assert.equal((await expect('저장')).result, 'ambiguous');
});

test('app, keys, pointer, scroll and clipboard copy pass through the guarded executor', async t => {
  const { state, inspect, call } = fixture(t);
  const open = appId => call('open', { scope: selection.scope, appId });
  await assert.rejects(open('unknown_app'));
  assert.equal((await open('calculator')).state, 'verified');
  const execute = async (tool, args) => call(tool, { viewId: (await inspect()).viewId, ...args });
  assert.equal((await execute('move', { at })).state, 'verified');
  assert.equal((await execute('scroll', { at, dy: -80 })).state, 'verified');
  assert.equal((await execute('press', { chord: 'control+c' })).state, 'verified');
  assert.equal((await execute('capture', { area: { kind: 'screen' } })).state, 'verified');
  assert.deepEqual(state.calls.map(s => s.action), ['open', 'move', 'scroll', 'press', 'copy_region']);
  assert.equal(state.calls.at(-1).w, 1000);
  state.unverified = true;
  assert.equal((await execute('scroll', { at, dy: 20 })).state, 'unknown');
});

test('typing requires the same editable, non-password field and literal text', async t => {
  const { state, inspect, call } = fixture(t);
  const typed = async text => {
    const { viewId, targets } = await inspect();
    return call('type', { viewId, text, targetRef: targets[0].targetRef });
  };
  await assert.rejects(typed('sent\n'));
  await assert.rejects(typed('ghp_dontshareme'));
  await assert.rejects(typed('비밀번호 123456'));
  await typed('문서 제목');
  const old = await inspect();
  state.focus.field.id = 'other-field';
  await assert.rejects(call('type', { viewId: old.viewId, text: 'wrong' }));
  state.focus.field.acceptsText = false;
  await assert.rejects(typed('blocked'));
  assert.deepEqual(state.calls.map(s => s.text), ['문서 제목']);
});

test('a text field can be marked but never converted to a clickable UIA target', async t => {
  const { state, inspect, call } = fixture(t);
  const { viewId, targets } = await inspect();
  const targetRef = targets.find(t => t.role === 'textbox').targetRef;
  await call('highlight', { viewId, mark: { kind: 'box', targetRef } });
  assert.equal(state.marks[0].w, 1000);
  await assert.rejects(call('click', { viewId, at: { targetRef }, kind: 'single' }));
  state.focus.field.acceptsText = false;
  await assert.rejects(call('highlight', { viewId, mark: { kind: 'box', targetRef } }));
  assert.equal(state.calls.length, 0);
});

test('window mode respects native limits for launch, capture, shortcuts and pointer gestures', async t => {
  const { state, call, inspect } = fixture(t, { selected: { ...selection, mode: 'window' } });
  const { viewId } = await inspect();
  await assert.rejects(call('open', { scope: selection.scope, appId: 'calculator' }));
  await assert.rejects(call('capture', { viewId, area: { kind: 'screen' } }));
  await assert.rejects(call('press', { viewId, chord: 'alt+tab' }));
  await assert.rejects(call('move', { viewId, at }));
  await assert.rejects(call('click', { viewId, at, kind: 'right' }));
  state.unpinned = true;
  await assert.rejects(call('press', { viewId, chord: 'tab' }));
  assert.deepEqual(state.calls, []);
});
