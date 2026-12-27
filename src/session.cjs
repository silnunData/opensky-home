'use strict';
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const win = require('./windows.cjs');
const { createDesktop } = require('./desktop.cjs');
const { createFlows } = require('./flows.cjs');

const windowsTools = new Set(win.tools.map(t => t.name));
const desktopTools = new Set(require('./base-tools.json').slice(4, 17).map(t => t.name));
const panels = { provider: 'ai', privacy: 'more', approvals: 'ask', display: 'more', login: 'main' };
const token = prefix => prefix + '_' + randomUUID();
const pending = task => ['awaiting_user', 'paused'].includes(task.state);
const check = (ok, msg) => { if (!ok) throw Error(msg); };

function jobs() {
  const all = new Map();
  function job(state, evidence = '', completedSteps = 0) {
    const jobId = token('job');
    all.set(jobId, { state, evidence: String(evidence).slice(0, 1600), completedSteps });
    if (all.size > 100) all.delete(all.keys().next().value);
    return { jobId, state };
  }
  function get(jobId) {
    const item = all.get(jobId);
    check(item, '이 세션에 유효한 작업 번호가 없습니다.');
    return item;
  }
  return { job, get, pending: () => [...all.values()].filter(pending) };
}

function createSession(api, host, confirm, adapters = {}) {
  const native = adapters.windows || win;
  const history = jobs();
  let binding, active, savedDisplay;
  const ctx = { api, confirm, selfPid: process.pid, job: history.job, scope };
  ctx.assertForeground = (target, signal) => native.assertForeground(target, process.pid, signal);
  const desktop = (adapters.desktop || createDesktop)(ctx);
  ctx.checkView = async (id, signal) => {
    const selected = await desktop.checkView(id, signal);
    await ctx.assertForeground(selected, signal);
    return selected;
  };
  const flows = (adapters.flows || createFlows)(ctx);
  const windows = native.createWindows(ctx);

  function forget() {
    binding = undefined;
    desktop.clear();
    windows.clear?.();
    api.windowOnly.clear();
    if (savedDisplay) {
      Object.assign(api.workScreen, savedDisplay);
      savedDisplay = undefined;
    }
    host.windowOnly = undefined;
  }
  host.stopped = () => {
    forget();
    if (active && !['opensky_voice', 'opensky_scope'].includes(active.name)) active.controller.abort();
  };
  function stop() {
    active?.controller.abort();
    api.stop();
    forget();
    for (const task of history.pending()) {
      task.state = 'cancelled';
      task.evidence = '남은 요청을 취소했습니다. 이미 전달한 동작은 되돌리지 않습니다.';
    }
  }
  function scope() {
    check(binding, 'opensky_scope에서 대상 창 또는 화면을 먼저 선택하세요.');
    check((binding.mode === 'window') === api.windowOnly.active &&
      (binding.mode === 'window' ? api.windowOnly.pin === binding.pin : api.shared().id === binding.display),
      '공유 대상이 변경되었습니다. 다시 선택하세요.');
    return binding;
  }
  function current() {
    if (!binding) return { state: 'unbound' };
    try {
      const { scope: id, windowRef, mode } = scope();
      return { state: 'bound', scope: id, windowRef, mode };
    } catch { forget(); return { state: 'unbound' }; }
  }
  async function pick(action, signal) {
    check(!api.state().lesson && !api.state().setupActive, '진행 중인 학습과 앱 설정을 먼저 마치세요.');
    const single = action === 'pick_window';
    const mode = single ? 'window' : 'display';
    check(await confirm(single ? '창 하나만 공유' : '화면 전체 공유',
      '허용을 누른 후 4초 안에 대상 창을 맨 앞으로 가져오세요. 이어서 대상을 다시 확인합니다.', signal),
      '공유 요청을 취소했습니다.');
    await delay(4000, undefined, { signal });
    const target = await native.foreground(process.pid, signal);
    const display = api.screen.getDisplayMatching(api.screen.screenToDipRect(null, target.rect));
    const label = String(target.app).replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 100);
    check(await confirm('OpenSky Home · ' + label,
      single ? '현재 창의 내용과 확인된 조작만 허용합니다. 다른 창으로 바뀌면 다시 선택하세요.'
        : '이 창이 있는 모니터 전체(' + display.bounds.width + ' × ' + display.bounds.height +
          ')를 공유합니다. 다른 앱과 알림이 포함될 수 있습니다. 화면 조작과 앱 실행도 요청할 수 있습니다.', signal),
      '공유를 승인하지 않았습니다.');
    await native.assertForeground(target, process.pid, signal);
    signal.throwIfAborted();
    forget();
    try {
      host.windowOnly = single;
      if (single) {
        const source = await api.foregroundWindow();
        check(source?.token && String(target.hwnd) === source.id, '현재 창을 확인하지 못했습니다.');
        await api.windowOnly.select(source.token);
        check(api.windowOnly.pin?.id === source.id, '선택한 창이 바뀌었습니다.');
      } else {
        const w = api.workScreen;
        savedDisplay = { id: w.id, followed: w.followed, disconnected: w.disconnected };
        if (w.all().length > 1) w.choose(display.id);
        check(api.shared().id === display.id, '선택한 모니터를 확인하지 못했습니다.');
      }
      signal.throwIfAborted();
      binding = { hwnd: target.hwnd, pid: target.pid, birth: target.birth, mode,
        display: display.id, pin: api.windowOnly.pin, scope: token('scope'), windowRef: token('win') };
      return current();
    } catch (error) { forget(); throw error; }
  }
  function capabilities() {
    const s = api.state();
    return {
      runtime: 'connected', scopeMode: current().mode || 'none',
      listening: Boolean(s.voice), sharing: Boolean(s.sharing),
      controlNames: !!api.namesShared(), localSpeech: s.hasWhisper,
      engine: !s.configured ? 'none' : ['local', 'minicpm'].includes(s.provider) ? 'local' : 'configured',
      busy: !!active || s.busy, awaitingUser: history.pending().length,
    };
  }
  function diagnose(checkName) {
    const state = api.state();
    const checks = [];
    function add(check, ok, hint, other = 'unavailable') {
      if (checkName === 'all' || checkName === check) checks.push({ check, state: ok ? 'ready' : other, hint });
    }
    add('display', api.screen.getAllDisplays().length > 0, '연결된 모니터를 확인했습니다.');
    add('capture', false, api.capturesOff() ? 'Windows에서 캡처가 차단됐습니다.' : '실제 캡처는 승인 후 inspect에서 확인합니다.',
      api.capturesOff() ? 'restricted' : 'unverified');
    add('focus', !!binding && String(api.frontNow()) === String(binding.hwnd), '선택한 창을 맨 앞으로 가져오세요.', 'unverified');
    add('pointer', false, '포인터를 움직이거나 클릭하지 않았습니다.', 'skipped');
    add('speech', state.hasWhisper || (state.direct && state.configured), '음성 경로만 검사합니다. 녹음은 시작하지 않습니다.');
    add('model', state.configured, '연결 설정 유무만 확인합니다. 제공자에게 요청을 보내지 않습니다.');
    return { checks };
  }
  async function run(name, args, signal) {
    if (name === 'opensky_scope') return pick(args.action, signal);
    if (name === 'opensky_settings') {
      check(await confirm('OpenSky 설정', args.panel + ' 설정을 로컬 앱에서 엽니다. 변경 사항은 직접 확인하세요.', signal), '취소되었습니다.');
      if (args.panel === 'setup') api.setup.open('welcome');
      else {
        await api.show({ listen: false });
        api.ui('open', panels[args.panel] || args.panel);
      }
      return { state: 'awaiting_user', evidence: '설정 화면을 열었습니다. 변경은 앱에서 직접 완료하세요.' };
    }
    if (name === 'opensky_resume') {
      const item = history.get(args.jobId);
      check(pending(item), '사용자 확인을 기다리는 작업만 이어갈 수 있습니다.');
      await ctx.checkView(args.viewId, signal);
      const done = await confirm('직접 수행한 단계 확인', item.evidence + '\n해당 단계를 직접 완료하셨나요? 자동으로 재실행하지 않습니다.', signal);
      await ctx.checkView(args.viewId, signal);
      signal.throwIfAborted();
      if (done && pending(item)) {
        item.state = 'verified';
        item.evidence = '사용자가 직접 완료했다고 확인했습니다. 자동 재실행은 하지 않았습니다.';
      }
      return { jobId: args.jobId, state: item.state };
    }
    if (windowsTools.has(name) || desktopTools.has(name)) {
      if (desktopTools.has(name)) await ctx.assertForeground(scope(), signal);
      check(!api.state().lesson && !api.state().setupActive, '열려 있는 학습 또는 설정 화면을 먼저 마치세요.');
      try {
        await api.beginInput(signal);
        if (windowsTools.has(name)) return await windows(name, args, signal);
        return await desktop(name, args, signal);
      } finally { api.endInput(); }
    }
    return flows(name, args, signal);
  }
  async function dispatch(name, args, signal) {
    if (name === 'opensky_status') return { ...history.get(args.jobId) };
    if (name === 'opensky_capabilities') return capabilities();
    if (name === 'opensky_diagnose') return diagnose(args.check);
    if (name === 'opensky_scope' && args.action === 'current') return current();
    if (name === 'opensky_scope' && args.action === 'release') { stop(); return { state: 'released' }; }
    if (name === 'opensky_cancel') {
      if (args.target.jobId) {
        const item = history.get(args.target.jobId);
        if (!pending(item)) return { state: 'already_finished', released: false };
        item.state = 'cancelled';
        item.evidence = '확인 대기를 취소했습니다. 앱에서 이미 진행한 작업은 그대로입니다.';
        return { state: 'cancelled', released: false };
      }
      stop();
      return { state: 'cancelled', released: true };
    }
    check(!active, '다른 요청이 진행 중입니다. 완료를 기다리거나 opensky_cancel을 사용하세요.');
    const s = api.state();
    if (name !== 'opensky_voice') {
      check(!s.busy && !s.voice && !s.reviewing, '진행 중인 앱 작업을 먼저 마치세요.');
    }
    const controller = new AbortController();
    active = { controller, name };
    const combined = AbortSignal.any([signal, controller.signal]);
    signal.addEventListener('abort', stop, { once: true });
    try {
      combined.throwIfAborted();
      return await run(name, args, combined);
    } finally {
      signal.removeEventListener('abort', stop);
      active = undefined;
    }
  }
  return { dispatch, stop };
}
module.exports = { createSession, jobs };
