'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { compile, bind, workflow } = require('../upstream/app/workflows.js');
const { checkText } = require('./windows.cjs');

function workflowName(raw) {
  if (typeof raw !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/i.test(raw)) {
    throw Error('워크플로 이름을 확인하세요.');
  }
  return raw.toLowerCase();
}

function fingerprint(saved) {
  return createHash('sha256').update(JSON.stringify(saved)).digest('hex');
}

function describe(name, saved) {
  const template = saved?.version === 2 ? compile(saved.steps, true) : compile(saved, false);
  const digest = fingerprint(saved);
  const revision = (Number.parseInt(digest.slice(0, 8), 16) & 0x7fffffff) || 1;
  const item = { workflowId: name, name, revision, fields: template.fields, steps: template.steps.length };
  return { item, template, digest };
}

function createWorkflows({ api, job, checkView, scope }, { idle, approve, native, checkScope }) {
  const file = path.join(api.directory, 'workflows.json');
  const plans = new Map();
  const results = new Map();
  let draft;

  function read() {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return {};
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error('워크플로 파일을 확인하세요.');
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
    } catch {}
    throw Error('저장된 워크플로 형식을 확인하세요.');
  }

  function list({ cursor }) {
    const saved = read();
    const keys = Object.keys(saved).sort();
    const offset = cursor === undefined ? 0 : keys.indexOf(cursor);
    if (offset < 0) throw Error('목록을 처음부터 다시 불러오세요.');
    const items = [];
    for (const name of keys.slice(offset)) {
      let item;
      try {
        if (workflowName(name) !== name) continue;
        item = describe(name, saved[name]).item;
      } catch {
        // An invalid legacy entry must not hide all remaining workflows.
        continue;
      }
      if (items.length === 32) return { items, nextCursor: name };
      items.push(item);
    }
    return { items };
  }

  function lookup({ workflowId, revision }) {
    const name = workflowName(workflowId);
    const saved = read();
    if (!Object.hasOwn(saved, name)) throw Error('저장된 워크플로가 없습니다.');
    const entry = describe(name, saved[name]);
    if (revision !== entry.item.revision) throw Error('워크플로가 바뀌었습니다. 목록을 다시 확인하세요.');
    return entry;
  }

  // The native loader calls this *after* it has read the file. Even a
  // replacement during the app's focus handoff cannot change the action.
  async function withRevision(entry, operation) {
    if (globalThis.__openskyCheckReplay) throw Error('이미 워크플로 작업 중입니다.');
    let matched = false;
    globalThis.__openskyCheckReplay = (name, saved) => {
      if (matched || name !== entry.item.name || fingerprint(saved) !== entry.digest) {
        throw Error('워크플로가 변경되었습니다.');
      }
      matched = true;
    };
    try {
      const result = await operation();
      if (result === 'done' && !matched) throw Error('워크플로 버전 검증에 실패했습니다.');
      return result;
    } finally {
      delete globalThis.__openskyCheckReplay;
    }
  }

  async function remove(args, signal) {
    const entry = lookup(args);
    const { name, revision } = entry.item;
    if (!await approve('워크플로 삭제', name + ' (버전 ' + revision + ')을 삭제합니다. 복구할 수 없습니다.', signal)) {
      return job('cancelled', '삭제를 취소했습니다.');
    }
    if (lookup(args).digest !== entry.digest) throw Error('워크플로가 바뀌었습니다.');
    await withRevision(entry, async () => {
      await workflow('delete workflow ' + name, { directory: api.directory });
      return 'done';
    });
    return job('verified', '지정한 워크플로를 삭제했습니다.');
  }

  function activeDraft(draftId) {
    const lesson = api.state().lesson;
    if (!draft || draft.draftId !== draftId || !lesson || lesson !== draft.lesson || lesson.saving) {
      throw Error('앱에서 학습 초안이 변경되었거나 종료되었습니다.');
    }
    return lesson;
  }

  function review(draftId) {
    const lesson = activeDraft(draftId);
    if (!lesson.editor) {
      if (!lesson.draft()) throw Error('앱에서 지원하는 명령을 하나 이상 수행하세요.');
      draft.steps = lesson.lines.length;
      api.manageLearning('review workflow');
      const editor = api.state().lesson;
      if (!editor?.editor) throw Error('앱에서 검토 창을 열 수 없습니다.');
      draft.lesson = editor;
    }
    return { draftId, state: 'review', steps: draft.steps };
  }

  async function learn({ request }, signal) {
    const { kind } = request;
    if (kind === 'review' || kind === 'discard') {
      activeDraft(request.draftId);
      idle(signal, true);
      if (kind === 'discard') {
        if (!await approve('워크플로 초안 폐기', '아직 저장하지 않은 초안이 사라집니다.', signal, true)) {
          throw Error('초안 폐기를 취소했습니다.');
        }
        activeDraft(request.draftId);
        api.forgetLesson();
        draft = undefined;
        return { draftId: request.draftId, state: 'discarded', steps: 0 };
      }
      await api.show({ listen: false });
      idle(signal, true);
      return review(request.draftId);
    }

    const name = workflowName(request.workflowId);
    const compose = kind === 'compose';
    if (compose) {
      const { steps } = compile(request.steps, true);
      if (steps.every(step => step.action === 'wait')) throw Error('대기 이외의 단계가 필요합니다.');
      for (const step of request.steps) checkText(step, 5000);
    }
    if (Object.hasOwn(read(), name)) throw Error('같은 이름의 워크플로가 이미 있습니다.');
    const detail = compose
      ? name + '\n제안된 명령을 앱에서 검토합니다. Enter로 저장하거나 Esc로 취소하세요.'
      : name + '\n앱에서 직접 입력하는 명령으로 학습합니다. Esc로 취소할 수 있습니다. AI 요청은 화면을 공유할 수 있습니다.';
    if (!await approve(compose ? '워크플로 작성' : '워크플로 학습', detail, signal)) {
      throw Error('학습 요청을 취소했습니다.');
    }
    await api.show({ listen: false });
    idle(signal);
    if (api.state().windowOnly) throw Error('한 창만 공유하는 동안에는 학습할 수 없습니다.');
    api.manageLearning('learn workflow ' + name);
    const lesson = api.state().lesson;
    if (lesson?.name !== name) throw Error('앱에서 학습을 시작할 수 없습니다.');
    draft = { draftId: 'draft_' + randomUUID(), lesson, steps: 0 };
    if (compose) {
      // Use the real lesson editor, which only accepts a save command.
      // Never put a model-supplied command in the general-purpose input bar.
      lesson.lines = request.steps.slice();
      return review(draft.draftId);
    }
    return { draftId: draft.draftId, state: 'learning', steps: 0 };
  }

  async function save({ draftId }, signal) {
    activeDraft(draftId);
    idle(signal, true);
    await api.show({ listen: false });
    idle(signal, true);
    review(draftId);
    return job('awaiting_user', '앱에서 내용을 확인하고 Enter로 저장하세요. 저장 여부는 목록에서 확인할 수 있습니다.');
  }

  async function prepare({ workflowId, revision, inputs, viewId }, signal) {
    await checkView(viewId, signal);
    const target = await scope();
    checkScope(target, target.scope, signal);
    const entry = lookup({ workflowId, revision });
    const values = JSON.stringify(inputs);
    const bound = bind(entry.template, values);
    for (const step of bound) if (step.text) checkText(step.text, 5000, true);
    const steps = bound.map((step, i) => (i + 1) + '. ' + JSON.stringify(step)).join('\n');
    const detail = entry.item.name + '\n' + steps;
    if (detail.length > 1500) throw Error('검토 화면에 표시할 수 있도록 워크플로 입력을 줄여 주세요.');
    const preview = entry.item.name + ' · ' + bound.map(step => step.action).join(' → ');
    const planId = 'plan_' + randomUUID();
    const expires = Date.now() + 60_000;
    if (plans.size >= 16) plans.delete(plans.keys().next().value);
    plans.set(planId, { entry, values, viewId, target, expires, detail });
    setTimeout(() => plans.delete(planId), 60_000).unref();
    return { planId, preview, expiresAt: new Date(expires).toISOString(), state: 'awaiting_user' };
  }

  async function execute(plan, signal) {
    const { entry, values, viewId, target, expires, detail } = plan;
    async function validate() {
      await checkView(viewId, signal);
      const current = await scope();
      checkScope(current, target.scope, signal);
      if (Date.now() >= expires || current.windowRef !== target.windowRef || current.mode !== target.mode ||
          lookup(entry.item).digest !== entry.digest) throw Error('계획이 만료되었거나 대상이 바뀌었습니다.');
    }
    await validate();
    if (!await approve('워크플로 실행', detail, signal)) return job('cancelled', '실행을 취소했습니다.');
    await validate();
    const text = 'run workflow ' + entry.item.name + ' ' + values;
    const kind = await withRevision(entry, () => native({ text }, signal));
    if (kind === 'done') return job('verified', 'OpenSky에서 실행 완료를 확인했습니다.', entry.item.steps);
    return job('unknown', '완료가 확인되지 않았습니다. 이미 실행한 단계가 있을 수 있으니 앱을 확인하세요.');
  }

  async function run({ planId }, signal) {
    if (results.has(planId)) return results.get(planId);
    const plan = plans.get(planId);
    if (!plan) throw Error('사용할 수 없는 계획입니다. 다시 준비하세요.');
    plans.delete(planId);
    const pending = execute(plan, signal);
    if (results.size >= 64) results.delete(results.keys().next().value);
    results.set(planId, pending);
    try {
      return await pending;
    } catch (error) {
      results.delete(planId);
      throw error;
    }
  }

  return { opensky_list_workflows: list, opensky_prepare_workflow: prepare, opensky_run: run,
    opensky_delete_workflow: remove, opensky_learn_workflow: learn, opensky_save_workflow: save };
}

module.exports = { createWorkflows };
