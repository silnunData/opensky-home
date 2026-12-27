'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const text = maxLength => ({ type: 'string', minLength: 1, maxLength });
const tag = prefix => ({ type: 'string', pattern: '^' + prefix + '_[a-f0-9]{24}$' });
const array = items => ({ type: 'array', items, minItems: 1, maxItems: 12, uniqueItems: true });
const windowRef = tag('win');
const viewId = tag('tree');
const targetRef = tag('item');
const point = object({ x: integer(0, 65535), y: integer(0, 65535) });
const pixel = integer(-2147483648, 2147483647);
const size = object({ width: integer(0, 2147483647), height: integer(0, 2147483647) });
const rect = object({ x: pixel, y: pixel, ...size.properties });
const bool = { type: 'boolean' };
const verified = { type:'string', const:'verified' };
const windowResult = object({
  windowRef, app: text(100), state: { type:'string', enum:['normal','minimized','maximized'] }, rect,
});
const control = object({
  targetRef, role: text(100), label: {type:'string',maxLength:100},
  rect, parent: {anyOf:[targetRef,{type:'null'}]}, editable:bool, selectable:bool,
});
const outputs = {
  window_list: object({windows:{type:'array',maxItems:64,items:object({...windowResult.properties, selected:bool})}}),
  ui_tree: object({viewId, windowRef, client:size, controls:{type:'array',maxItems:100,items:control}, truncated:bool}),
  drag: object({state:{type:'string',const:'unknown'},inputSent:{type:'boolean',const:true}}),
  clipboard: {...object({state:verified,text:{type:'string',maxLength:2000}}),required:['state']},
};
const changed = object({state:verified,window:windowResult});
const batch = object({state:verified,completed:integer(1,12)});
function tool(name, description, inputSchema, readOnlyHint = false) {
  const outputSchema=outputs[name] || (name.startsWith('window_') ? changed : batch);
  return { name: 'opensky_' + name, description, inputSchema,
    outputSchema,
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, openWorldHint: false } };
}
const tools = [
  tool('window_list', '사용자 확인 후 현재 데스크톱의 접근 가능한 앱 창을 나열합니다. 제목과 문서 내용은 제외합니다. 창 참조는 범위 승인과 별개입니다.', object({}), true),
  tool('window_focus', '이미 승인된 창을 앞으로 가져옵니다. 최소화 상태에서는 먼저 복원해야 합니다.', object({windowRef})),
  tool('window_move', '일반 창을 모니터 작업 영역 안으로 이동합니다. x, y는 가상 화면 기준 창 왼쪽 위의 물리 픽셀입니다.', object({windowRef, x:integer(-65535,65535), y:integer(-65535,65535)})),
  tool('window_resize', '승인된 일반 창의 바깥쪽 크기를 물리 픽셀로 조절합니다.', object({windowRef, width:integer(100,65535), height:integer(70,65535)})),
  tool('window_state', '승인된 창을 최소화, 최대화하거나 복원합니다. 이후에는 대상과 화면을 다시 확인하세요.', object({windowRef, state:{type:'string',enum:['minimize','maximize','restore']}})),
  tool('ui_tree', '승인된 창의 Windows UI Automation 컨트롤과 창 참조를 조회합니다. 좌표는 클라이언트 영역 기준 물리 픽셀입니다. 편집값과 암호 필드는 제외합니다.', object({}), true),
  tool('drag', '방금 ui_tree로 확인한 같은 창의 클라이언트 내부에서만 왼쪽 드래그합니다. from과 to는 클라이언트 기준 물리 픽셀입니다. 결과는 다시 조회해야 합니다.', object({viewId,from:point,to:point})),
  tool('multi_select', 'ui_tree에서 확인한 같은 다중 선택 목록에서 선택 상태를 추가합니다. 기존 항목은 해제하지 않습니다.', object({viewId,targets:array(targetRef)})),
  tool('multi_edit', 'ui_tree에서 확인한 편집란의 값을 교체합니다. 자동 저장될 수 있습니다. 일괄 처리 중 실패하면 완료한 필드를 다시 실행하지 마세요.', object({viewId,edits:array(object({targetRef,text:{type:'string',maxLength:512}}))})),
  tool('clipboard', '사용자가 허용한 일반 텍스트만 최대 2,000자까지 읽거나 씁니다. 읽은 내용은 로컬 미리보기에서 다시 허용한 경우에만 반환됩니다.',
    {type:'object',properties:{action:{type:'string',enum:['read','write']},text:text(2000)},required:['action'],additionalProperties:false,
      oneOf:[object({action:{type:'string',const:'read'}}),object({action:{type:'string',const:'write'},text:text(2000)})]})
];

function requireThat(ok, message) {
  if (!ok) throw new Error(message);
}
function checkAbort(signal) {
  if (signal?.aborted) throw new Error('작업이 중단되었습니다. 이미 보낸 입력은 다시 확인하세요.');
}
let compiling;
function environment() {
  const env={};
  for (const key of ['SystemRoot','WINDIR','TEMP','TMP']) if (process.env[key]) env[key]=process.env[key];
  return env;
}
async function compile() {
  requireThat(process.platform === 'win32', 'Windows is required for this operation.');
  const system=process.env.SystemRoot || process.env.WINDIR;
  requireThat(system && path.isAbsolute(system), 'Windows directory unavailable.');
  const fw=path.join(system,'Microsoft.NET',process.arch==='ia32'?'Framework':'Framework64','v4.0.30319');
  const wpf=path.join(fw,'WPF');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'opensky-windows-'));
  const file=path.join(dir,'Windows.exe');
  // Only the executable we generated in a fresh private directory is eligible for cleanup.
  process.once('exit',()=>{
    try { fs.unlinkSync(file); } catch {}
    try { fs.rmdirSync(dir); } catch {}
  });
  const refs=['mscorlib.dll','System.dll','System.Core.dll','System.Drawing.dll','System.Web.Extensions.dll','System.Windows.Forms.dll']
    .map(r=>path.join(fw,r)).concat(['UIAutomationClient.dll','UIAutomationTypes.dll','WindowsBase.dll'].map(r=>path.join(wpf,r)));
  try {
    await promisify(execFile)(path.join(fw,'csc.exe'),['/nologo','/noconfig','/nostdlib+','/target:exe','/optimize+','/codepage:65001',
      '/out:'+file,...refs.map(r=>'/r:'+r),path.resolve(__dirname,'../native/Windows.cs')],
      {shell:false,windowsHide:true,env:environment(),cwd:dir,timeout:15000,maxBuffer:65536});
  } catch (error) {
    const codes=[...new Set((error.stdout||'').match(/CS\d{4}/g) || [])].slice(0,8);
    throw new Error('Windows helper compilation failed. Check .NET Framework 4.x and WPF. '+codes.join(', '));
  }
  return file;
}
async function invoke(payload, signal) {
  checkAbort(signal);
  const file=await (compiling ??= compile().catch(error=>{compiling=undefined;throw error;}));
  checkAbort(signal);
  return new Promise((resolve,reject)=>{
    const child=spawn(file,[],{shell:false,windowsHide:true,cwd:path.dirname(file),env:environment(),stdio:['pipe','pipe','ignore']});
    const output=[];
    let size=0, timer, grace, stopReason, finished=false;
    const close=(error,value)=>{
      if(finished) return;
      finished=true;
      clearTimeout(timer);clearTimeout(grace);
      signal?.removeEventListener('abort',onAbort);
      if(error) reject(error); else resolve(value);
    };
    const stop=reason=>{
      if(finished || stopReason) return;
      stopReason=reason;
      // Let the helper's finally block release the mouse on cancellation.
      child.stdin.end('cancel\n');
      grace=setTimeout(()=>{child.kill();},1500);
    };
    const onAbort=()=>stop('cancelled');
    timer=setTimeout(()=>stop('deadline'),payload.op.startsWith('multi_')?22000:8500);
    signal?.addEventListener('abort',onAbort,{once:true});
    child.stdin.on('error',()=>{});
    child.stdout.on('data',buf=>{size+=buf.length; if(size>262144)stop('output_limit'); else output.push(buf);});
    child.on('error',()=>close(new Error('Windows helper could not start.')));
    child.on('close',code=>{
      let data;
      if(code===0 && size<=262144) {
        try { data=JSON.parse(Buffer.concat(output).toString('utf8')); } catch {}
      }
      if(data?.ok && !stopReason) return close(null,data.result);
      const reason=stopReason || (/^[a-z_]{1,40}$/.test(data?.reason||'') ? data.reason : 'unverified');
      close(new Error('Windows '+reason+' · 확인된 단계 '+(data?.completed||0)+'개. 이전 동작의 처리 여부를 확인한 뒤 계속하세요.'));
    });
    child.stdin.write(JSON.stringify(payload)+'\n');
  });
}

const id=prefix=>prefix+'_'+randomBytes(12).toString('hex');
const sameRect=(a,b)=>!!a&&!!b&&['x','y','width','height'].every(k=>a[k]===b[k]);
function isBound(wanted, actual) {
  return !!wanted && !!actual && String(wanted.hwnd)===String(actual.hwnd) && wanted.pid===actual.pid &&
    (!wanted.birth || wanted.birth===actual.birth) && (!wanted.rect || sameRect(wanted.rect,actual.rect)) &&
    (!wanted.client || sameRect(wanted.client,actual.client)) && (!wanted.stamp || wanted.stamp===actual.stamp);
}
const foreground=(selfPid,signal)=>invoke({op:'foreground',selfPid:selfPid??process.pid},signal);
async function assertForeground(binding,selfPid,signal) {
  const now=await foreground(selfPid,signal);
  requireThat(isBound(binding,now),'대상 창이 바뀌었습니다. 창을 다시 선택하세요.');
  return now;
}
const clean=s=>String(s||'').replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu,' ').slice(0,100);
const sensitive=/(?:\b(?:bearer|basic)\s+\S+|password|passphrase|비밀번호|인증번호|복구 코드|(?:private|secret|api)[ _-]?key|\b(?:sk-|ghp_|github_pat_|xox[baprs]-|AKIA)\S{6,}|[a-zA-Z0-9_-]{40,}|\b\d{13,19}\b)/i;
function checkText(value,max,lines=false) {
  requireThat(typeof value==='string' && value.length<=max && !sensitive.test(value) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(value) &&
    (lines || !/[\t\n\r]/.test(value)), '민감하거나 지원되지 않는 텍스트입니다. 직접 입력하세요.');
}
function windowInfo(b,ref) {
  return {windowRef:ref,app:clean(b.app),state:b.state,rect:b.rect};
}
function checkShape(schema,x) {
  if(schema.type==='object') {
    requireThat(x && typeof x==='object' && !Array.isArray(x) && schema.required.every(k=>Object.hasOwn(x,k)) &&
      Object.keys(x).every(k=>Object.hasOwn(schema.properties,k)), 'Invalid object fields.');
    for (const k of Object.keys(x)) checkShape(schema.properties[k],x[k]);
  } else if(schema.type==='array') {
    requireThat(Array.isArray(x)&&x.length>=schema.minItems && x.length<=schema.maxItems,'Invalid list size.');
    for(const v of x)checkShape(schema.items,v);
  } else if(schema.type==='integer') {
    requireThat(Number.isSafeInteger(x)&&x>=schema.minimum && x<=schema.maximum,'Invalid integer.');
  } else {
    requireThat(typeof x==='string' && x.length<=(schema.maxLength||100) && x.length>=(schema.minLength||0) &&
      (!schema.enum||schema.enum.includes(x)) && (!schema.pattern||new RegExp(schema.pattern).test(x)),'Invalid string.');
  }
}

function createWindows(context, driver=invoke) {
  const selfPid=context.selfPid??process.pid;
  const windows=new Map();
  const shareNames=()=>context.api?.namesShared?.()===true || context.namesShared?.()===true;
  let view, busy=false, generation=new AbortController();
  const clear=()=>{
    generation.abort();
    generation=new AbortController();
    windows.clear();
    view=undefined;
  };
  const putWindow=binding=>{
    if(windows.size>=64) windows.delete(windows.keys().next().value);
    const ref=id('win');
    windows.set(ref,{binding,expires:Date.now()+60000});
    return ref;
  };
  async function dispatch(name,args,signal) {
    const spec=tools.find(t=>t.name===name);
    requireThat(spec,'Unknown Windows tool.');
    checkShape(spec.inputSchema,args);
    const op=name.slice('opensky_'.length);
    const call=async (operation,parts={})=>{
      checkAbort(signal);
      const result=await driver({...parts,op:operation,selfPid},signal);
      checkAbort(signal);
      return result;
    };
    const confirm=async (title,detail)=>{
      checkAbort(signal);
      requireThat(typeof context.confirm==='function' && await context.confirm(title,detail,signal)===true,'사용자가 허용하지 않았습니다.');
      checkAbort(signal);
    };
    const bound=async binding=>{
      checkAbort(signal);
      requireThat(isBound(await context.scope(),binding),'선택한 창의 범위가 바뀌었습니다. 다시 선택하세요.');
      checkAbort(signal);
    };
    const active=async()=>{
      const binding=await call('foreground');
      await bound(binding);
      return binding;
    };
    if(op==='window_list') {
      await confirm('창 목록 조회','현재 데스크톱의 접근 가능한 앱 이름, 창 상태와 위치를 공유합니다. 문서 제목은 제외합니다.');
      const list=await call('list');
      let selected;
      // Listing can also be used before choosing a window.
      try {selected=await context.scope();} catch {checkAbort(signal);}
      checkAbort(signal);
      windows.clear(); view=undefined;
      return {windows:list.windows.map(b=>({...windowInfo(b,putWindow(b)),selected:isBound(selected,b)}))};
    }
    if(op.startsWith('window_')) {
      const entry=windows.get(args.windowRef);
      requireThat(entry && entry.expires>Date.now(),'창 목록이 만료되었습니다. 다시 조회하세요.');
      const b=entry.binding;
      await bound(b);
      const {windowRef:ref,...extra}=args;
      const change=op==='window_focus'?'대상 창 활성화':op==='window_move'?'창 이동':op==='window_resize'?'창 크기 변경':'창 상태 변경';
      await confirm(change,clean(b.app)+' · '+b.rect.x+','+b.rect.y+' · '+b.rect.width+'×'+b.rect.height+'\n'+JSON.stringify(extra));
      await bound(b);
      requireThat(entry.expires>Date.now(),'확인 시간이 만료되었습니다.');
      windows.clear();view=undefined;
      const result=await call(op,{binding:b,...extra});
      return {state:result.state,window:windowInfo(result.window,putWindow(result.window))};
    }
    if(op==='ui_tree') {
      const b=await active();
      const names=shareNames();
      await confirm('창 컨트롤 조회',clean(b.app)+'의 컨트롤 종류와 위치를 모델에 전달합니다.'+
        (names?' 이름도 전달합니다. 이름에 개인정보가 포함될 수 있습니다.':' 컨트롤 이름은 보내지 않습니다.'));
      await bound(b);
      const tree=await call('tree',{binding:b});
      await bound(b);
      const disclose=names && shareNames();
      const items=new Map(), ids=new Map();
      const controls=tree.controls.map(item=>{
        const ref=id('item');
        requireThat(!ids.has(item.id),'중복된 접근성 식별자입니다.');
        const visible={targetRef:ref,role:clean(item.role),label:!disclose || sensitive.test(item.label)?'':clean(item.label),
          rect:item.rect,parent:ids.get(item.parent)||null,editable:item.editable,selectable:item.selectable};
        ids.set(item.id,ref);
        items.set(ref,{...visible,id:item.id});
        return visible;
      });
      view={id:id('tree'),items,binding:b,snapshot:tree.snapshot,expires:Date.now()+45000};
      return {viewId:view.id,windowRef:putWindow(b),client:{width:b.client.width,height:b.client.height},
        controls,truncated:tree.truncated};
    }
    if(op==='clipboard') {
      const write=args.action==='write';
      requireThat(write===Object.hasOwn(args,'text'),'Invalid clipboard request.');
      if(write)checkText(args.text,2000,true);
      const b=await active();
      const state=await call('clipboard_sequence',{binding:b});
      await confirm(write?'클립보드 교체':'클립보드 로컬 미리보기',write?
        '기존 내용을 아래 텍스트로 교체합니다.\n'+JSON.stringify(args.text):'일반 텍스트를 이 PC에서 확인합니다. 전송 전 내용을 다시 보여 드립니다.');
      await bound(b);
      const result=await call(args.action,{binding:b,sequence:state.sequence,text:args.text});
      if(!write) {
        checkText(result.text,2000,true);
        await confirm('클립보드 내용을 모델에 전달','민감한 값이 있다면 취소하세요.\n'+JSON.stringify(result.text));
        await bound(b);
      }
      return result;
    }
    const current=view;
    requireThat(current && current.id===args.viewId && current.expires>Date.now(),'UI 트리가 만료되었습니다. 다시 조회하세요.');
    const b=current.binding;
    await bound(b);
    view=undefined;
    let extra,detail;
    if(op==='drag') {
      const {from,to}=args;
      requireThat([from,to].every(p=>p.x<b.client.width && p.y<b.client.height) && (from.x!==to.x||from.y!==to.y),'드래그 범위를 확인하세요.');
      extra={from,to,snapshot:current.snapshot}; detail='('+from.x+', '+from.y+') → ('+to.x+', '+to.y+')';
    } else {
      const edit=op==='multi_edit';
      const entries=edit?args.edits:args.targets.map(targetRef=>({targetRef}));
      const labels=[],seen=new Set();
      const items=entries.map(entry=>{
        const item=current.items.get(entry.targetRef);
        requireThat(item && !seen.has(item.id) && (edit?item.editable:item.selectable),'대상 항목을 확인하세요.');
        seen.add(item.id);
        if(edit)checkText(entry.text,512);
        labels.push(JSON.stringify(item.label||item.role)+' ('+item.rect.x+','+item.rect.y+')'+(edit?' → '+JSON.stringify(entry.text):''));
        return {id:item.id,text:entry.text};
      });
      detail=labels.join('\n'); extra={items};
    }
    await confirm(op==='drag'?'창 내부 드래그':op==='multi_edit'?'입력란 값 교체':'여러 항목 선택',clean(b.app)+'\n'+detail);
    await bound(b);
    requireThat(current.expires>Date.now(),'승인 중 UI 트리가 만료되었습니다.');
    return call(op,{binding:b,...extra});
  }
  const run=async (name,args,signal)=>{
    requireThat(!busy,'Windows 작업이 진행 중입니다.');
    busy=true;
    try { return await dispatch(name,args,signal?AbortSignal.any([generation.signal,signal]):generation.signal); }
    finally { busy=false; }
  };
  return Object.assign(run,{clear});
}

module.exports={tools,createWindows,foreground,assertForeground,checkText,
  // Compilation and transport test only. Accepts no request, desktop actions or process parameters.
  selfTest:()=>invoke({op:'self_test',text:'한글 ✓'})};
