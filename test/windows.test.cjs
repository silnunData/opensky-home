'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Ajv = require('ajv');
const { tools, createWindows, selfTest } = require('../src/windows.cjs');

const ajv = new Ajv({ strict: true });
const contracts = new Map(tools.map(t=>[t.name,{input:ajv.compile(t.inputSchema),output:ajv.compile(t.outputSchema)}]));

function fixture() {
  const binding = {
    hwnd:'424242', pid:23, birth:'987654', app:'Example', state:'normal', stamp:'private-title-hash',
    rect:{x:-1,y:0,width:600,height:480}, client:{x:7,y:30,width:584,height:441},
  };
  const other={...binding,hwnd:'213',pid:24,birth:'10101'};
  const f = {
    selected:{hwnd:binding.hwnd,pid:binding.pid,birth:binding.birth},
    active:binding, prompts:[], calls:[], share:true, accept:()=>true, clipboard:'public',
    controls:[
      {id:'private#edit',role:'Edit',label:'필드',editable:true,selectable:false,
        rect:{x:10,y:15,width:200,height:30}},
      {id:'private#select',role:'ListItem',label:'항목',editable:false,selectable:true,
        rect:{x:10,y:55,width:200,height:30}},
      {id:'private#secret',role:'Button',label:'password',editable:false,selectable:false,
        rect:{x:10,y:90,width:200,height:30}},
    ],
  };
  const context={
    selfPid:17,
    scope:async()=>f.selected,
    api:{namesShared:()=>f.share},
    confirm:async(title,detail,signal)=>{
      f.prompts.push({title,detail});
      return f.accept(title,detail,signal);
    },
  };
  const run=createWindows(context,async q=>{
    f.calls.push(q);
    assert.equal(q.selfPid,17);
    if(q.op==='foreground')return f.active;
    if(q.op==='list')return {windows:[binding,other]};
    assert.deepEqual(q.binding,f.active);
    if(q.op==='tree')return {controls:f.controls,truncated:false,snapshot:'private#snapshot'};
    if(q.op.startsWith('window_'))return {state:'verified',window:binding};
    if(q.op.startsWith('multi_'))return {state:'verified',completed:q.items.length};
    if(q.op==='drag')return {state:'unknown',inputSent:true};
    if(q.op==='clipboard_sequence')return {sequence:12};
    assert.equal(q.sequence,12);
    if(q.op==='read')return {state:'verified',text:f.clipboard};
    if(q.op==='write')return {state:'verified'};
    assert.fail('Unexpected operation '+q.op);
  });
  f.call=async (op,args={},signal)=>{
    const name='opensky_'+op;
    const result=await run(name,args,signal);
    const {input,output}=contracts.get(name);
    assert.ok(input(args),ajv.errorsText(input.errors));
    assert.ok(output(result),ajv.errorsText(output.errors));
    assert.doesNotMatch(JSON.stringify(result),/private|424242|987654|"pid"|"hwnd"/);
    return result;
  };
  f.clear=run.clear;
  return f;
}

test('ten tools with strict schemas, including exclusive read/write arguments',()=>{
  assert.equal(contracts.size,10);
  const {input}=contracts.get('opensky_clipboard');
  assert.ok(!input({action:'read',text:'extra'}));
  assert.ok(!input({action:'write'}));
  assert.ok(input({action:'write',text:'한글'}));
});

test('native compile, mouse ABI and Korean pipe round trip without consulting the desktop',
  {skip:process.platform!=='win32'},async()=>{
    const result=await selfTest();
    assert.equal(result.state,'ready');
    assert.equal(result.mouseSize,result.bitness===64?40:28);
    assert.equal(result.echo,'한글 ✓');
  });

test('window_list redacts native bindings, identifies the scoped window and cannot authorize other windows',async()=>{
  const f=fixture();
  const {windows:[a,b]}=await f.call('window_list');
  assert.equal(a.selected,true);
  assert.equal(b.selected,false);
  assert.equal(a.rect.x,-1);
  await assert.rejects(f.call('window_focus',{windowRef:b.windowRef}),/범위/);
  assert.deepEqual(f.calls.map(q=>q.op),['list']);
  assert.equal(f.prompts.length,1);
  f.selected=null;
  assert.ok((await f.call('window_list')).windows.every(w=>!w.selected));
  await assert.rejects(f.call('window_focus',{windowRef:a.windowRef}),/만료/);
});

test('approved window operations mint a new reference and invalidate old ones',async()=>{
  const f=fixture();
  let [{windowRef}]=(await f.call('window_list')).windows;
  for (const [op,args] of [
    ['window_move',{x:-1200,y:10}],['window_resize',{width:800,height:600}],
    ['window_state',{state:'maximize'}],['window_focus',{}],
  ]) {
    const result=await f.call(op,{windowRef,...args});
    assert.notEqual(result.window.windowRef,windowRef);
    await assert.rejects(f.call(op,{windowRef,...args}),/만료/);
    windowRef=result.window.windowRef;
  }
  assert.equal(f.prompts.length,5);
  assert.equal(f.calls.length,5);
});

test('scope changes, PID reuse and revocation during an approval stop dispatch',async()=>{
  const f=fixture();
  const {windowRef}=await f.call('ui_tree');
  f.accept=()=>{f.selected.birth='987655';return true;};
  await assert.rejects(f.call('window_focus',{windowRef}),/범위/);
  await assert.rejects(f.call('ui_tree'),/범위/);
  f.accept=()=>{f.clear();return true;};
  await assert.rejects(f.call('window_list'),/중단/);
  assert.deepEqual(f.calls.map(q=>q.op),['foreground','tree','foreground']);
});

test('user denial or abort prevents list access and writes, including repeated requests',async()=>{
  const f=fixture();
  f.accept=()=>false;
  await assert.rejects(f.call('window_list'),/허용/);
  assert.equal(f.calls.length,0);
  const ctrl=new AbortController();
  f.accept=()=>{ctrl.abort();return true;};
  await assert.rejects(f.call('clipboard',{action:'write',text:'new'},ctrl.signal),/중단/);
  await assert.rejects(f.call('window_list',{},ctrl.signal),/중단/);
  assert.deepEqual(f.calls.map(q=>q.op),['foreground','clipboard_sequence']);
});

test('ui_tree redacts sensitive labels and honors control name sharing',async()=>{
  const f=fixture();
  assert.deepEqual((await f.call('ui_tree')).controls.map(row=>row.label),['필드','항목','']);
  f.share=false;
  assert.ok((await f.call('ui_tree')).controls.every(row=>row.label===''));
});

test('one-shot controls use the matching UIA pattern and local ids only',async()=>{
  const f=fixture();
  const first=await f.call('ui_tree');
  const edit={viewId:first.viewId,edits:[{targetRef:first.controls[0].targetRef,text:'새 값'}]};
  await f.call('multi_edit',edit);
  assert.deepEqual(f.calls.at(-1).items,[{id:'private#edit',text:'새 값'}]);
  await assert.rejects(f.call('multi_edit',edit),/만료/);
  const second=await f.call('ui_tree');
  await f.call('multi_select',{viewId:second.viewId,targets:[second.controls[1].targetRef]});
  assert.equal(f.calls.at(-1).items[0].id,'private#select');
  assert.equal(f.prompts.length,4);
});

test('reject duplicate, incorrect, expired and sensitive targets before dispatch',async()=>{
  const f=fixture();
  for(const edits of [
    t=>[{targetRef:t[0].targetRef,text:'one'},{targetRef:t[0].targetRef,text:'two'}],
    t=>[{targetRef:t[1].targetRef,text:'one'}],
    t=>[{targetRef:t[0].targetRef,text:'Bearer synthetic'}],
    t=>[{targetRef:t[0].targetRef,text:'line\nbreak'}],
  ]){
    const {controls,viewId}=await f.call('ui_tree');
    await assert.rejects(f.call('multi_edit',{viewId,edits:edits(controls)}));
  }
  const old=await f.call('ui_tree');
  await f.call('ui_tree');
  await assert.rejects(f.call('multi_select',{viewId:old.viewId,targets:[old.controls[1].targetRef]}),/만료/);
  assert.ok(!f.calls.some(q=>q.op.startsWith('multi_')));
});

test('drag binds a private snapshot, enforces client bounds and reports unverified effects',async()=>{
  const f=fixture();
  const {viewId,client}=await f.call('ui_tree');
  const from={x:3,y:4},to={x:5,y:6};
  await assert.rejects(f.call('drag',{viewId,from,to:{x:client.width,y:6}}),/범위/);
  const latest=await f.call('ui_tree');
  const result=await f.call('drag',{viewId:latest.viewId,from,to});
  assert.equal(result.state,'unknown');
  assert.equal(f.calls.at(-1).snapshot,'private#snapshot');
  assert.equal(f.prompts.length,3);
});

test('clipboard read is reviewed twice, secret values blocked, write verified',async()=>{
  const f=fixture();
  assert.equal((await f.call('clipboard',{action:'read'})).text,'public');
  assert.equal(f.prompts.length,2);
  assert.match(f.prompts.at(-1).detail,/public/);
  f.accept=()=>f.prompts.length<4;
  await assert.rejects(f.call('clipboard',{action:'read'}),/허용/);
  f.accept=()=>true;
  f.clipboard='password: example';
  await assert.rejects(f.call('clipboard',{action:'read'}),/민감/);
  assert.equal(f.prompts.length,5);
  const result=await f.call('clipboard',{action:'write',text:'다음\n줄'});
  assert.equal(result.state,'verified');
  assert.equal(f.calls.at(-1).text,'다음\n줄');
});

test('raw HWNDs, undocumented options, spoofed confirmations and clipboard arguments fail closed',async()=>{
  const f=fixture();
  for (const [op,args] of [
    ['window_list',{confirmed:true}], ['window_focus',{hwnd:123}],
    ['window_focus',{windowRef:'123'}], ['clipboard',{action:'write'}],
    ['clipboard',{action:'read',text:'extra'}], ['clipboard',{action:'write',text:'private key'}],
    ['ui_tree',{pid:123}], ['shell',{}],
  ]) await assert.rejects(f.call(op,args));
  assert.equal(f.calls.length,0);
  assert.equal(f.prompts.length,0);
});
