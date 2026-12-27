'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { isWorkflow } = require('../upstream/app/workflows.js');
const { desktopCommand } = require('../upstream/app/diagnostics.js');
const { cleanName } = require('../upstream/app/controls/map.js');
const { validate } = require('../upstream/app/commands.js');
const { createWorkflows } = require('./flows-workflows.cjs');
const { checkText } = require('./windows.cjs');
const tools = require('./base-tools.json').slice(17, 29);

function createFlows(context) {
  const { api, job, confirm, scope, assertForeground } = context;
  let session;

  function idle(signal, allowLesson = false) {
    signal?.throwIfAborted();
    const state = api.state();
    if (state.barReady === false || state.waylandOnly || state.setupActive) {
      throw Error('OpenSky 설정을 마치고 지원하는 데스크톱에서 다시 시도하세요.');
    }
    if (state.busy || state.reviewing || state.voice || (!allowLesson && state.lesson)) {
      throw Error('OpenSky에서 진행 중인 작업을 먼저 마치세요.');
    }
    return state;
  }

  function checkScope(target, expected, signal) {
    const state = idle(signal);
    if (!target || !expected || target.scope !== expected ||
        (state.windowOnly ? target.mode !== 'window' || !state.pinned : target.mode !== 'display')) {
      throw Error('OpenSky에서 공유 대상을 다시 선택하세요.');
    }
    return state;
  }

  async function foreground(token, signal) {
    const target = await scope();
    checkScope(target, token, signal);
    await assertForeground(target, signal);
    return checkScope(await scope(), token, signal);
  }

  async function approve(title, detail, signal, allowLesson = false) {
    const before = idle(signal, allowLesson);
    if (detail.length > 1500 || /[\u0000-\u0009\u000b-\u001f\u007f\p{Cf}]/u.test(detail)) {
      throw Error('확인할 내용이 너무 길거나 표시할 수 없는 문자가 있습니다.');
    }
    const accepted = await confirm(title, detail, signal);
    const after = idle(signal, allowLesson);
    if (before.epoch !== after.epoch || before.windowOnly !== after.windowOnly ||
        before.provider !== after.provider) throw Error('확인 중 OpenSky 상태가 변경되었습니다.');
    return accepted === true;
  }

  // Native run() can resolve before a live provider has produced its reply.
  // Keep readOnly in force until the request ends or a different one starts.
  // Capture the end kind only. Replies, credentials and screenshots stay local.
  async function native({ text, readOnly, browser }, signal) {
    idle(signal);
    if (globalThis.__openskyFlowEnd) throw Error('다른 작업을 처리 중입니다.');
    const release = browser ? null : api.setRequest(text, !!readOnly);
    let kind;
    let epoch;
    const current = () => release?.current?.() ?? api.state().epoch === epoch;
    const cancel = () => {
      if (current() && api.state().busy) api.stop();
    };
    globalThis.__openskyFlowEnd = value => { if (current()) kind = value; };
    try {
      const running = browser ? api.runBrowser(browser) : api.run(text);
      epoch = api.state().epoch;
      signal?.addEventListener('abort', cancel, { once: true });
      await running;
      while (current() && api.state().busy) await delay(80, undefined, { signal });
      signal?.throwIfAborted();
      return kind;
    } finally {
      signal?.removeEventListener('abort', cancel);
      delete globalThis.__openskyFlowEnd;
      release?.();
    }
  }

  function checkBrowser(signal) {
    if (idle(signal).windowOnly) throw Error('한 창만 공유하는 동안에는 격리 브라우저를 열거나 조작할 수 없습니다.');
  }

  function owns(browserId) {
    return !!session && session.browserId === browserId && api.browser.identity() === session.identity;
  }

  async function open({ url }, signal) {
    checkBrowser(signal);
    checkText(url, 1200);
    const command = api.browserCommand('open browser ' + url);
    if (command?.action !== 'open' || command.url !== new URL(url).href || api.browser.isOpen()) {
      throw Error('최종 HTTPS 주소와 이미 열려 있는 격리 창을 확인하세요.');
    }
    const { origin, searchParams, hash } = new URL(command.url);
    const keys = [...searchParams.keys(), ...new URLSearchParams(hash.slice(1)).keys()];
    if (keys.some(key => /(?:token|secret|password|signature|api[_-]?key|^code$)/i.test(key))) {
      throw Error('인증 정보가 포함된 주소는 직접 열어 주세요.');
    }
    if (!await approve('격리 브라우저 열기', command.url, signal)) throw Error('열기를 취소했습니다.');
    checkBrowser(signal);
    if (api.browser.isOpen()) throw Error('이미 격리 창이 열려 있습니다.');
    const kind = await native({ browser: command }, signal);
    const identity = api.browser.identity();
    if (kind !== 'done' || !identity) throw Error('격리 브라우저의 페이지를 열 수 없습니다.');
    session = { browserId: 'br_' + randomUUID(), identity, origin };
    return { browserId: session.browserId, origin };
  }

  async function browserAction({ browserId, action }, signal) {
    checkBrowser(signal);
    if (!owns(browserId)) throw Error('격리 브라우저 세션이 종료되거나 변경되었습니다.');
    const { kind, name, group, text, option } = action;
    for (const label of [name, group, option]) if (label !== undefined) checkText(label, 96);
    const command = { action: kind, name: cleanName(name) };
    if (group !== undefined) command.scope = cleanName(group);
    if (kind === 'type') {
      checkText(text, 5000, true);
      command.text = text;
    }
    if (kind === 'select') command.text = cleanName(option);
    if (!command.name || (group !== undefined && !command.scope) ||
        !['type', 'click', 'select'].includes(kind) || (kind !== 'click' && !command.text)) {
      throw Error('브라우저 그룹, 컨트롤 이름과 입력을 확인하세요.');
    }
    // Browser.perform performs the same native, per-control approval as
    // requests typed directly in the app. No DOM or JavaScript is accepted.
    const result = await native({ browser: command }, signal);
    if (result === 'done' && owns(browserId)) return job('verified', '격리 브라우저에서 조작을 확인했습니다.', 1);
    if (result === 'note') return job('cancelled', '브라우저 작업을 취소했습니다.');
    return job('unknown', '변경을 확인하지 못했습니다. 브라우저에서 결과를 확인하세요.');
  }

  async function close({ browserId }, signal) {
    if (!owns(browserId)) return { state: 'stale', evidence: '임시 창이 이미 닫혔거나 변경되었습니다.' };
    if (!await approve('격리 브라우저 닫기', session.origin + '\n임시 세션과 입력한 내용이 사라집니다.', signal)) {
      return { state: 'blocked', evidence: '닫기를 취소했습니다.' };
    }
    if (!owns(browserId)) return { state: 'stale', evidence: '확인하는 동안 창이 바뀌었습니다.' };
    api.browser.close();
    session = undefined;
    return { state: 'applied', evidence: '임시 창을 닫았습니다.' };
  }

  async function voice({ action }, signal) {
    signal?.throwIfAborted();
    if (action === 'stop') {
      if (api.state().voice) api.stop();
      return job('verified', '활성 음성 세션이 없습니다.');
    }
    const state = idle(signal);
    if (state.windowOnly) throw Error('한 창만 공유하는 동안에는 음성 세션을 시작할 수 없습니다.');
    const mode = state.liveMode ? 'request_live' : state.direct ? 'request_clip' : 'request_local';
    await api.show({ listen: false });
    idle(signal);
    const ready = state.configured && mode === action;
    api.ui('open', ready ? 'voice' : 'ai');
    return job('awaiting_user', ready
      ? '음성과 화면 공유 설정을 확인한 뒤 앱에서 직접 마이크를 누르세요.'
      : '원하는 음성 방식의 제공자를 앱에서 선택하고 공유 설정을 확인한 뒤 직접 마이크를 누르세요.');
  }

  async function assist({ text, mode, scope: token }, signal) {
    const state = await foreground(token, signal);
    checkText(text, 1000);
    if (!text?.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) ||
        desktopCommand(text) || isWorkflow(text) || api.browserCommand(text)) {
      throw Error('일반 요청 한 문장을 사용하세요. 워크플로와 브라우저는 전용 도구에서 처리합니다.');
    }
    const step = api.localStep(text);
    const local = mode === 'builtin_only';
    const ask = mode === 'ask';
    if (!local && !ask && mode !== 'act') throw Error('지원하지 않는 요청 모드입니다.');
    if (local) {
      if (!step || step.action === 'record') throw Error('지원하는 내장 명령이 아닙니다. 녹화는 전용 도구를 사용하세요.');
      validate([step]);
    } else if (!state.configured || step) {
      throw Error('AI 제공자를 설정하세요. 내장 명령은 builtin_only를 사용하세요.');
    }
    const title = local ? '내장 명령 실행' : ask ? '읽기 전용 화면 질문' : 'AI 데스크톱 작업 허용';
    const detail = local ? JSON.stringify(step) :
      '제공자 ' + state.provider + '에 요청과 ' + (state.windowOnly ? '선택한 창' : '화면') +
      '을 공유합니다. 비용이 발생할 수 있습니다.' + (ask ? '' : ' AI가 여러 단계로 컴퓨터를 조작할 수 있습니다.');
    if (!await approve(title, detail + '\n\n' + JSON.stringify(text), signal)) return job('cancelled', '요청을 취소했습니다.');
    const after = await foreground(token, signal);
    if (state.language !== after.language || state.provider !== after.provider ||
        (local && JSON.stringify(api.localStep(text)) !== JSON.stringify(step))) {
      throw Error('명령 또는 서비스 설정이 변경되었습니다.');
    }
    const prompt = ask ? 'Answer this question about the visible screen without taking any action: ' + text : text;
    const result = await native({ text: prompt, readOnly: ask }, signal);
    if (result === 'done') return job('verified', 'OpenSky가 작업 완료를 보고했습니다.');
    if (result === 'reply' && ask) return job('verified', '읽기 전용 요청의 응답을 OpenSky 앱에 표시했습니다.');
    return job('unknown', '응답과 실행 결과를 OpenSky 앱에서 확인하세요.');
  }

  async function record({ seconds, scope: token }, signal) {
    const state = await foreground(token, signal);
    const text = 'record ' + seconds;
    const step = api.localStep(text);
    if (state.windowOnly || step?.action !== 'record' || step.seconds !== seconds) {
      throw Error('녹화는 선택한 화면에서만 사용할 수 있습니다.');
    }
    validate([step]);
    if (!await approve('화면 녹화', seconds + '초 동안 화면 전체를 소리 없이 녹화하고 동영상 폴더에 저장합니다. Esc로 중지하세요.', signal)) {
      return job('cancelled', '녹화를 취소했습니다.');
    }
    await foreground(token, signal);
    await api.show({ listen: false });
    if (idle(signal).windowOnly) throw Error('공유 대상이 변경되었습니다.');
    const kind = await native({ text }, signal);
    return kind === 'done'
      ? job('verified', 'OpenSky에서 동영상 폴더에 녹화를 저장했습니다.')
      : job('unknown', '저장 결과를 확인하지 못했습니다. 앱과 동영상 폴더를 확인하세요.');
  }

  const handlers = {
    ...createWorkflows(context, { idle, approve, native, checkScope }),
    opensky_browser_open: open,
    opensky_browser_action: browserAction,
    opensky_browser_close: close,
    opensky_voice: voice,
    opensky_assist: assist,
    opensky_record: record,
  };
  return async (name, args, signal) => {
    signal?.throwIfAborted();
    if (!Object.hasOwn(handlers, name)) throw Error('지원하지 않는 OpenSky 작업입니다.');
    return handlers[name](args, signal);
  };
}

module.exports = { createFlows, tools };
