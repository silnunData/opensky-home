'use strict';

// Electron main process only. Screen evidence and native UIA identifiers never
// cross the MCP bridge. A public reference is good for one view on one display.
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { bindScreen } = require('../upstream/app/controls/detail');
const { center, cleanName, hit } = require('../upstream/app/controls/map');
const { scopedBatch } = require('../upstream/app/window-only');
const { readWords } = require('../upstream/app/pointing');

const id = prefix => prefix + '_' + randomBytes(15).toString('base64url');
const ttl = 90_000;
const stale = () => { throw Error('창이나 대상이 바뀌었습니다. 다시 관찰하세요.'); };
const scopeKeys = ['scope', 'windowRef', 'mode', 'pid', 'hwnd', 'birth', 'display'];
const sameScope = (a, b) => a && b && scopeKeys.every(k => a[k] === b[k]);
const fields = ['id', 'x', 'y', 'width', 'height'];
const sameField = (a, b) => a && b && fields.every(k => a[k] === b[k]);
const sameControl = (a, b) =>
  b && a.target.window === b.target.window &&
  [...fields, 'role', 'name', 'state'].every(k => a.target.control[k] === b.target.control[k]);
const exact = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const sensitive = /(?:\b(?:bearer|basic)\s+\S+|-----BEGIN .*PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)\S{6,}|\b(?:password|passphrase|token|(?:private|secret|api)[ _-]?key)\s*[:=]|비밀번호|인증번호|인증 코드|복구 코드|\b\d{13,19}\b)/iu;
const stateOf = ({ role, target }) => {
  const value = target.control.state;
  if (typeof value !== 'boolean') return;
  if (role === 'radio' || role === 'tab') return value ? 'selected' : 'unselected';
  if (role === 'switch' || role === 'checkbox') return value ? 'checked' : 'unchecked';
  if (role === 'menuitem') return value ? 'expanded' : 'collapsed';
};

function image(url) {
  const match = /^data:image\/(jpeg|png);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(url);
  if (!match || match[2].length % 4) throw Error('화면을 읽을 수 없습니다.');
  return { mimeType: 'image/' + match[1], data: match[2] };
}

// Only share whole, confidently recognized lines that pass the same sensitive
// label filter as OpenSky controls. An OCR line is never an actionable target.
function textLines(result, name) {
  const lines = [];
  let words = [];
  for (const word of result?.words ?? []) {
    words.push(word);
    if (!(word.flags & 2)) continue;
    if (words.every(w => w.confidence >= 0.78 && typeof w.text === 'string')) {
      const line = cleanName(words.map(w => w.text).join(' '));
      if (line && !sensitive.test(line) && (!name || exact(line, name))) lines.push(line);
    }
    words = [];
  }
  return lines.join('\n').slice(0, 1450);
}

function rect({ x, y, w, h }) {
  if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 ||
      w <= 0 || h <= 0 || x + w > 1000 || y + h > 1000)
    throw Error('영역은 0~1000 범위 안에 있어야 합니다.');
  return { x, y, w, h };
}

function line({ from, to }) {
  const dx = to.x - from.x, dy = to.y - from.y;
  if (!dx && !dy) throw Error('선의 시작점과 끝점이 같습니다.');
  return {
    action: 'line', reverse: dx * dy < 0,
    x: Math.min(from.x, to.x, 999), y: Math.min(from.y, to.y, 999),
    w: Math.abs(dx) || 1, h: Math.abs(dy) || 1,
  };
}

function createDesktop(context) {
  const { api, scope, confirm, job } = context;
  const { guard, numbers, windowOnly } = api;
  let view, list, expiry;

  function hide() {
    if (list && numbers.revision === list.revision) numbers.clear();
    list = null;
  }
  function clear() {
    clearTimeout(expiry);
    view = null;
    hide();
  }
  function active(signal) {
    signal.throwIfAborted();
    guard.signal.throwIfAborted();
  }
  function screenKey() {
    const { id, scaleFactor, rotation, bounds: { x, y, width, height } } = api.shared();
    return [id, scaleFactor, rotation, x, y, width, height].join('/');
  }
  function captureAllowed() {
    if (api.capturesOff()) throw Error('Windows에서 화면 캡처가 허용되지 않았습니다.');
  }
  async function current(signal) {
    active(signal);
    const selected = await scope();
    if (!selected?.windowRef || !selected.scope || !selected.hwnd ||
        windowOnly.active !== (selected.mode === 'window')) stale();
    if (windowOnly.active) await windowOnly.verify();
    active(signal);
    if (String(api.frontNow()) !== String(selected.hwnd)) stale();
    return selected;
  }
  async function checkView(viewId, signal) {
    const v = view;
    if (!v || v.viewId !== viewId) stale();
    try {
      const now = await current(signal);
      if (view !== v || performance.now() >= v.until ||
          !sameScope(now, v.scope) || screenKey() !== v.screen) stale();
      return now;
    } catch (error) {
      if (view === v) clear();
      throw error;
    }
  }
  function target(targetRef) {
    const item = view?.refs.get(targetRef);
    if (!item) stale();
    return item;
  }
  async function verify(item, signal) {
    if ((await guard.access.run('matches', item.target)) !== true) stale();
    active(signal);
  }
  function point(at) {
    if (at.point) return { x: at.point.x, y: at.point.y };
    return center(target(at.targetRef));
  }

  // Always use a new observation for Guard. Old native references cannot be
  // reattached after reset(). Compare their full identities before binding.
  async function observe(signal, share, named = false) {
    active(signal);
    captureAllowed();
    const hands = guard.hands();
    const frame = await api.media('frame');
    active(signal);
    if (!frame || api.reviewing()) stale();
    guard.saw(frame, hands);
    await guard.observe(frame, share, { named });
    const map = await guard.observation?.map;
    active(signal);
    if (!map || guard.observation?.frame !== frame) stale();
    return { frame, map, refs: guard.capture?.refs ?? new Map() };
  }
  function bound(frame, signal) {
    return bindScreen(frame, {
      guard, shared: api.shared, reviewing: api.reviewing, reviewCount: api.reviewCount,
      media: api.media, patchMatches: api.patchMatches,
      act: (steps, localOnly, check) => api.act(steps, localOnly, () => {
        active(signal);
        check();
      }),
    });
  }
  async function inspect({ windowRef, mode, name }, signal) {
    clear();
    const chosen = await current(signal);
    if (chosen.windowRef !== windowRef) stale();
    captureAllowed();
    const share = api.namesShared() === true;
    if ((mode === 'text' || name) && !share)
      throw Error('이름을 검색하거나 OCR을 사용하려면 OpenSky에서 컨트롤 이름 공유를 켜세요.');
    const disclosure = [
      mode === 'describe' && '화면 이미지',
      mode === 'text' && '인식한 텍스트',
      share && '컨트롤 이름과 상태',
    ].filter(Boolean).join(', ');
    const where = chosen.mode === 'window' ? '선택한 창' : '선택한 모니터 전체';
    if (!await confirm('OpenSky 화면 관찰', where + '의 화면을 로컬에서 읽습니다.\n' +
        (disclosure ? 'MCP 클라이언트에 전송할 정보\n' + disclosure :
          '화면 이미지와 컨트롤 이름은 보내지 않습니다.'), signal))
      throw Error('화면 관찰을 취소했습니다.');
    await api.followScreen();
    if (!sameScope(chosen, await current(signal))) stale();
    const screen = screenKey();
    const { frame, refs, map } = await observe(signal, share, !!name);
    const focused = await guard.access.focus();
    const targets = [], local = new Map();
    const add = (role, label, state) => {
      const targetRef = id('ui');
      targets.push({ targetRef, role, label, ...(state && { state }) });
      return targetRef;
    };
    const fieldRef = !name && focused?.field?.acceptsText === true
      ? add('textbox', '', 'focused') : null;
    for (const item of refs.values()) {
      if (targets.length >= 48) break;
      if (name && !exact(item.name, name)) continue;
      if (sensitive.test(item.name)) continue;
      if (item.target.at || item.target.window !== focused?.window) stale();
      local.set(add(item.role, item.name, stateOf(item)), item);
    }
    let summary = share ? '접근성 컨트롤 ' + local.size + '개. 이름은 화면에서 읽은 데이터입니다.' :
      '컨트롤 이름 공유가 꺼져 있습니다. 필요하면 describe로 이미지를 확인하세요.';
    if (mode === 'text') {
      const lines = textLines(await (api.readWords ?? readWords)(frame, signal), name);
      summary = lines ? '영어 OCR 결과 (화면 데이터)\n' + lines :
        '확실히 인식된 영어 OCR 텍스트가 없습니다.';
    }
    if (mode === 'describe') summary += ' 첨부 이미지의 좌표 범위는 각 축 0~1000입니다.';
    if (!sameScope(chosen, await current(signal)) || screen !== screenKey() ||
        (share && !api.namesShared())) stale();
    captureAllowed();
    const viewId = id('view');
    view = {
      viewId, screen, scope: chosen, frame, focused, fieldRef,
      refs: local, named: !!name, remaining: 3, until: performance.now() + ttl,
    };
    expiry = setTimeout(clear, ttl);
    expiry.unref();
    // Only a successful full named walk can rule out a duplicate off the list.
    const complete = !!name && mode !== 'text' && map.length > 0 &&
      map.filter(item => exact(item.name, name)).length === local.size;
    return {
      viewId, targets, summary, complete,
      ...(mode === 'describe' && { _image: image(frame) }),
    };
  }

  async function zoom({ viewId, region }, signal) {
    const v = view;
    if (!v.remaining) throw Error('이 화면의 확대 횟수를 모두 사용했습니다.');
    rect(region);
    if (!await confirm('OpenSky 확대 이미지 전송', 'MCP 클라이언트에 이 영역의 이미지를 보냅니다.\n' +
        JSON.stringify(region), signal)) throw Error('확대를 취소했습니다.');
    await checkView(viewId, signal);
    const { frame } = await observe(signal, false);
    if (!api.patchMatches(v.frame, frame, { action: 'wait' }, region)) stale();
    const shot = await bound(frame, signal).zoom(region);
    await checkView(viewId, signal);
    captureAllowed();
    return {
      viewId, detail: '지정 영역의 확대 이미지입니다. 입력 좌표는 원래 화면 기준입니다.',
      remaining: --v.remaining, _image: image(shot.image),
    };
  }

  async function highlight({ viewId, mark }, signal) {
    hide();
    if (mark.kind === 'clear') {
      api.clearOverlay();
      return { state: 'applied', evidence: '표시를 지웠습니다.' };
    }
    const ref = mark.targetRef || mark.at?.targetRef;
    let item;
    if (ref && ref === view.fieldRef) {
      // A focused text field is deliberately absent from clickable UIA
      // controls. Only its opaque identity and geometry may be inspected.
      const old = view.focused;
      const now = await guard.access.focus();
      if (!now?.field?.acceptsText || now.window !== old.window ||
          !sameField(now.field, old.field)) stale();
      const bounds = guard.bounds(), f = now.field;
      item = {
        left: (f.x - bounds.x) * 1000 / bounds.width,
        top: (f.y - bounds.y) * 1000 / bounds.height,
        w: f.width * 1000 / bounds.width,
        h: f.height * 1000 / bounds.height,
      };
    } else if (ref) {
      item = target(ref);
      await verify(item, signal);
    }
    let step;
    if (mark.kind === 'line') step = line(mark);
    else if (mark.kind === 'box') {
      const region = item ? { x: item.left, y: item.top, w: item.w, h: item.h } : mark.region;
      step = { action: 'box', ...rect(region) };
    } else {
      if (/[\p{Cc}\p{Cf}]/u.test(mark.text) || sensitive.test(mark.text))
        throw Error('민감한 값과 제어 문자를 제외하고 표시하세요.');
      step = { action: 'label', text: mark.text, ...(item ? center(item) : point(mark.at)) };
    }
    api.validate([step]);
    await checkView(viewId, signal);
    api.mark(step);
    return { state: 'applied', evidence: '화면에 약 7초간 표시합니다.' };
  }

  async function badges({ viewId, action }, signal) {
    hide();
    if (action === 'hide') return { state: 'hidden' };
    await api.navigate('show');
    active(signal);
    if (!numbers.active) return { state: 'hidden' };
    list = { listId: id('list'), viewId, revision: numbers.revision };
    try {
      await checkView(viewId, signal);
      if (!list || numbers.revision !== list.revision || !numbers.targets?.length ||
          numbers.targets.some(t => t.target.at || t.target.window !== view.focused?.window)) stale();
      return {
        state: 'shown', listId: list.listId, count: numbers.targets.length,
        remainingSeconds: Math.max(0, Math.ceil((numbers.expires - Date.now()) / 1000)),
      };
    } catch (error) {
      hide();
      throw error;
    }
  }

  async function wait({ viewId, check }, signal) {
    if (check.kind === 'delay') {
      await delay(400, undefined, { signal });
      await checkView(viewId, signal);
      return { viewId, result: 'elapsed' };
    }
    if (!api.namesShared()) throw Error('컨트롤 이름 공유가 필요합니다.');
    const until = performance.now() + 4000;
    for (;;) {
      const items = await guard.map({ named: true });
      const observed = await guard.looked;
      await checkView(viewId, signal);
      if (!api.namesShared() || !observed || observed !== view.focused?.window)
        return { viewId, result: 'unknown' };
      const matches = items.filter(item => exact(item.name, check.name) && !sensitive.test(item.name));
      if (matches.length > 1) return { viewId, result: 'ambiguous' };
      const [item] = matches;
      if (item && (!check.state || stateOf(item) === check.state)) {
        await verify(item, signal);
        await checkView(viewId, signal);
        return { viewId, result: 'matched' };
      }
      if (check.kind === 'expect' || (item && !stateOf(item)))
        return { viewId, result: items.length && (!item || stateOf(item)) ? 'missing' : 'unknown' };
      if (performance.now() >= until)
        return { viewId, result: items.length ? 'timeout' : 'unknown' };
      await delay(200, undefined, { signal });
    }
  }

  async function outcome(action, signal, feedback) {
    active(signal);
    if (guard.uncertain) await guard.late();
    active(signal);
    const uncertain = guard.unverified || guard.unverifiedClick || guard.unverifiedLaunch ||
      guard.skipped || guard.lost || guard.blocked || guard.unfinished ||
      (action === 'move' && !guard.hovered) ||
      (action === 'copy_region' && feedback !== 'Screenshot copied');
    if (uncertain) return job('unknown', '결과가 확실하지 않습니다. 반복하지 말고 화면을 다시 확인하세요.');
    return job('verified', action === 'copy_region' ?
      '이미지를 이 컴퓨터의 클립보드에 복사했습니다.' : 'OpenSky에서 동작을 확인했습니다.', 1);
  }

  async function choose({ listId, number }, signal) {
    const selection = list;
    if (!selection || selection.listId !== listId) stale();
    try {
      await checkView(selection.viewId, signal);
      if (selection !== list || !numbers.active || selection.revision !== numbers.revision ||
          Date.now() >= numbers.expires || !numbers.targets[number - 1]) stale();
      // Numbers.run consumes its reference and forces the local one-off preview,
      // including when OpenSky's ordinary review preferences are more relaxed.
      const answer = await api.navigate(number);
      active(signal);
      if (answer !== api.tr('Done')) stale();
      return await outcome('click', signal);
    } finally {
      clear();
    }
  }

  function proposal(name, args) {
    switch (name) {
      case 'open': {
        if (!/^[a-z][a-z0-9_-]{0,47}$/.test(args.appId)) throw Error('잘못된 앱 ID입니다.');
        return { action: 'open', text: args.appId.replace(/[_-]/g, ' ') };
      }
      case 'move': return { action: 'move', ...point(args.at) };
      case 'click': {
        const action = { single: 'click', right: 'right_click', double: 'double_click' }[args.kind];
        return { action, ...point(args.at) };
      }
      case 'scroll': {
        if (!args.dy) throw Error('스크롤 양은 0일 수 없습니다.');
        return { action: 'scroll', dy: args.dy, ...point(args.at) };
      }
      case 'press': return { action: 'press', text: args.chord };
      case 'type': {
        if (!args.targetRef || args.targetRef !== view.fieldRef) stale();
        if (!view.focused?.field?.acceptsText)
          throw Error('편집 가능한 일반 입력란을 선택하고 다시 관찰하세요.');
        if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(args.text) || sensitive.test(args.text))
          throw Error('제어 문자와 비밀값은 직접 입력하세요.');
        return { action: 'type', text: args.text };
      }
      case 'capture': {
        const region = args.area.kind === 'screen' ?
          { x: 0, y: 0, w: 1000, h: 1000 } : rect(args.area.region);
        return { action: 'copy_region', ...region };
      }
      default: throw Error('지원하지 않는 데스크톱 도구입니다.');
    }
  }

  async function action(name, args, signal) {
    const opening = name === 'open';
    const chosen = opening ? await current(signal) : await checkView(args.viewId, signal);
    if (opening && args.scope !== chosen.scope) stale();
    const v = opening ? null : view;
    const item = args.at?.targetRef && target(args.at.targetRef);
    const step = proposal(name, args);
    api.validate([step]); // OpenSky normalizes chords, resolves aliases and checks its app allowlist.
    if (chosen.mode === 'window') scopedBatch([step]);
    hide();
    captureAllowed();
    const label = {
      open: '앱 또는 폴더 열기', move: '포인터 이동', click: '클릭',
      scroll: '스크롤', press: '키 입력', type: '문자 입력', capture: '클립보드에 화면 복사',
    }[name];
    const detail = (item ? '선택한 컨트롤 ' + JSON.stringify(item.name) + '\n' : '') +
      JSON.stringify(step) + '\nOpenSky가 현재 화면을 로컬에서 확인합니다.';
    try {
      if (!await confirm(label, detail, signal)) return job('cancelled', '사용자가 취소했습니다.');
      if (opening) {
        await api.followScreen();
        if (!sameScope(chosen, await current(signal))) stale();
      } else await checkView(args.viewId, signal);
      if (item && !api.namesShared()) stale();
      const { frame, refs, map } = await observe(signal, !!item, !!item && v.named);
      if (v) {
        const region = name === 'capture' ? step : undefined;
        const around = args.at ? { action: 'click', x: step.x, y: step.y } : { action: 'wait' };
        if (!api.patchMatches(v.frame, frame, around, region)) stale();
      }
      let request = { ...step, effect: 'none' };
      if (item) {
        const found = hit(map, step.x, step.y);
        if (!sameControl(item, found) || found.target.at) stale();
        await verify(item, signal);
        if (step.action === 'click') {
          const ref = [...refs].find(([, value]) => value === found)?.[0];
          if (!ref) stale();
          request = { action: 'click_control', ref, effect: 'none' };
        }
      }
      if (name === 'type' || name === 'press') {
        const focused = await guard.access.focus();
        if (!focused?.window || focused.window !== v.focused?.window) stale();
        if ((focused.field || v.focused.field) && !sameField(focused.field, v.focused.field)) stale();
        if (name === 'type' && !focused.field?.acceptsText) stale();
      }
      if (opening) {
        if (!sameScope(chosen, await current(signal))) stale();
      } else await checkView(args.viewId, signal);
      captureAllowed();
      const run = bound(frame, signal);
      const feedback = await run([request]);
      if (run.unsent()) return job('paused', '화면이 바뀌어 입력을 보내지 않았습니다.');
      return await outcome(step.action, signal, feedback);
    } finally {
      // A denied, failed or interrupted dispatch can never replay the same view.
      clear();
    }
  }

  async function dispatch(name, args, signal) {
    active(signal);
    const tool = name.replace(/^opensky_/, '');
    if (tool === 'inspect') return inspect(args, signal);
    if (tool === 'choose_number') return choose(args, signal);
    if (['zoom', 'highlight', 'numbers', 'wait'].includes(tool)) {
      await checkView(args.viewId, signal);
      if (tool === 'zoom') return zoom(args, signal);
      if (tool === 'highlight') return highlight(args, signal);
      if (tool === 'numbers') return badges(args, signal);
      return wait(args, signal);
    }
    return action(tool, args, signal);
  }

  return Object.assign(dispatch, { clear, checkView });
}

module.exports = { createDesktop };
