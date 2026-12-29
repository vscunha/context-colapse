import test from 'node:test';
import assert from 'node:assert/strict';
import { thresholds, state, plan, collapseDraft, recover } from '../lib/core.mjs';
import { install } from '../lib/adapter.mjs';
const message = (id, role = 'user', extra = {}) => ({type:'message', id, message:{role, content:`message ${id}`, ...extra}});
const make = (n, first=1) => Array.from({length:n},(_,i)=>message(`e${first+i}`, i%2?'assistant':'user'));
// Match Pi's appendContextEdit replacement contract instead of accepting arbitrary drafts.
const validateDraft = e => {
  if (e.type !== 'context_edit' || e.replacement === null) return;
  const r = e.replacement;
  assert.ok(r && typeof r === 'object' &&
    (typeof r.content === 'string' || Array.isArray(r.content)),
    'Context edit replacement must be null or contain string/array content');
};
const persist = (branch,drafts) => {
  drafts.forEach(validateDraft);
  branch.push(...drafts.map((e,i)=>({...e,id:`draft${branch.length+i}`})));
};
const model={provider:'test',id:'model',contextWindow:200000};

test('thresholds honor model overrides and reject unavailable limits',()=>{
  assert.deepEqual(thresholds(model,{tokens:155000},{compaction:{reserveTokens:20000,modelOverrides:{'test/model':{reserveTokens:40000}}}}),{used:155000,limit:160000,fraction:155000/160000,action:136000,warning:128000,enabled:true});
  assert.equal(thresholds(model,{tokens:null}),null);
  assert.equal(thresholds({contextWindow:4096},{tokens:2000}),null);
  assert.equal(thresholds(model,{tokens:1000},{compaction:{enabled:false}}).enabled,false);
});

test('two collapses preserve earlier summaries, last 10 and exact raw history',()=>{
  const branch=make(20), original=structuredClone(branch);
  let s=state(branch,branch), p=plan(s);
  assert.equal(p.ids.length,10); assert.equal(p.throughId,'e10');
  persist(branch,collapseDraft(p,'first summary'));
  branch.push(...make(10,21)); s=state(branch,branch); p=plan(s);
  assert.equal(p.ids.length,10); assert.equal(p.throughId,'e20');
  assert.ok(!p.ids.includes('e1'));
  persist(branch,collapseDraft(p,'second summary'));
  s=state(branch,branch);
  assert.equal(s.records.size,2); assert.equal(s.raw.length,10);
  assert.deepEqual(branch.slice(0,20),original);
  assert.match(s.edits.get('e1').content,/first summary/);
  assert.match(s.edits.get('e11').content,/second summary/);
  assert.equal(JSON.parse(JSON.parse(recover(branch,s,{eventId:'e1'})).data).message.content,'message e1');
  assert.equal(JSON.parse(JSON.parse(recover(branch,s,{collapseId:'e1'})).data).length,10);
});

test('tool batches are kept intact at a cutoff, including parallel results',()=>{
  const b=make(20);
  b[8]=message('e9','assistant',{content:[{type:'toolCall',id:'a'},{type:'toolCall',id:'b'}]});
  b[9]=message('e10','toolResult',{toolCallId:'a'});
  b[10]=message('e11','toolResult',{toolCallId:'b'});
  const s=state(b,b);
  assert.equal(plan(s).throughId,'e8');
  assert.equal(plan(s,'e10').throughId,'e8');
  assert.throws(()=>plan(s,'e11'));
});

test('system, metadata, custom messages, prior edits and native compactions are excluded',()=>{
  const b=[message('sys','system'),{type:'custom_message',id:'warn'},{type:'compaction',id:'native'},...make(21),{type:'context_edit',targetId:'e1',replacement:'foreign edit'}];
  const s=state(b,b);
  assert.equal(s.raw.length,20);
  assert.equal(plan(s).ids[0],'e2');
  for(const id of ['sys','warn','native','e1']) assert.ok(!plan(s).ids.includes(id));
});

test('retrieve is branch-scoped, paginates exactly, and rejects invalid input',()=>{
  const b=make(20); b[0].message.content='😀'.repeat(12000);
  const s=state(b,b); let offset=0, text='';
  do { const page=JSON.parse(recover(b,s,{eventId:'e1',offset,limit:751})); text+=page.data; offset=page.nextOffset; } while(offset!==null);
  assert.deepEqual(JSON.parse(text),b[0]);
  assert.throws(()=>recover(b,s,{eventId:'missing'}));
  assert.throws(()=>recover(b,s,{eventId:'e1',collapseId:'e1'}));
  assert.throws(()=>recover(b,s,{eventId:'e1',limit:0}));
});

test('branch restoration and native selection do not reselect archived events',()=>{
  const b=make(20); persist(b,collapseDraft(plan(state(b,b)),'summary'));
  const resumed=structuredClone(b);
  assert.equal(state(resumed,resumed).records.size,1);
  assert.equal(state(resumed.slice(0,20),resumed.slice(0,20)).records.size,0);
  assert.equal(state(resumed,resumed.slice(12)).raw.length,8);
});

function mock(branch, tokens) {
  const handlers={}, tools={}, commands={}, sent=[];
  const pi={on:(name,fn)=>handlers[name]=fn,registerTool:t=>tools[t.name]=t,
    registerCommand:(name,cmd)=>commands[name]=cmd,
    sendUserMessage:(message,options)=>sent.push({message,options}),
    getSettings:()=>({compaction:{reserveTokens:0}})};
  const Type=new Proxy({}, {get:()=>()=>({})});
  install(pi,Type);
  const ctx={model,getContextUsage:()=>({tokens}),sessionManager:{getBranch:()=>branch,buildContextEntries:()=>branch}};
  return {handlers,tools,ctx,commands,sent};
}

test('hook stays silent below warning; warns without performing collapse',()=>{
  const b=make(20);
  let h=mock(b,159999);
  assert.equal(h.handlers.context({messages:[]},h.ctx),undefined);
  h=mock(b,160000);
  const out=h.handlers.context({messages:[]},h.ctx);
  assert.match(out.messages[0].content,/Approaching threshold/);
  assert.match(out.messages[0].content,/throughEventId e10/);
  assert.equal(b.length,20);
  h=mock(b,170000);
  const warning = h.handlers.context({messages:[]},h.ctx).messages[0].content;
  assert.match(warning,/Threshold reached/);
  assert.match(warning,/next eligible action you MUST follow the collapse skill/);
});

test('adapter commits requested collapse only on completed boundary, handles conflicts',async()=>{
  const b=make(20), {handlers,tools,ctx}=mock(b,170000);
  const req=await tools.collapse.execute('x',{throughEventId:'e10',summary:'state'},null,null,ctx);
  const toolResult={toolName:'collapse',details:req.details};
  assert.equal(handlers.turn_end({outcome:'aborted',toolResults:[toolResult]},ctx),undefined);
  const conflict=handlers.turn_end({outcome:'completed',toolResults:[toolResult],entries:[{type:'context_edit',targetId:'e2',replacement:'other'}]},ctx);
  assert.match(conflict.entries.at(-1).content,/Conflicting/);
  assert.equal(conflict.continue,undefined);
  const result=handlers.turn_end({outcome:'completed',toolResults:[toolResult],entries:[]},ctx);
  assert.equal(result.entries.length,11);
  assert.equal(result.continue,true);
  persist(b,result.entries);
  assert.equal(state(b,b).raw.length,10);
  const res=await tools.retrieve.execute('r',{collapseId:'e1'},null,null,ctx);
  assert.equal(JSON.parse(JSON.parse(res.content[0].text).data).length,10);
});

test('manual slash command invokes user-only skill after idle', async()=>{
  const h=mock(make(20),1000);
  let idleCalls=0;
  h.ctx.waitForIdle=async()=>{
    const expected=idleCalls++;
    assert.equal(h.sent.length,expected);
    await Promise.resolve();
    assert.equal(h.sent.length,expected);
  };
  await h.commands.collapse.handler('',h.ctx);
  assert.equal(idleCalls,1);
  assert.deepEqual(h.sent,[{message:'/skill:collapse',options:{expandPromptTemplates:true}}]);
  await h.commands.collapse.handler('continue tests',h.ctx);
  assert.equal(idleCalls,2);
  assert.deepEqual(h.sent,[
    {message:'/skill:collapse',options:{expandPromptTemplates:true}},
    {message:'/skill:collapse continue tests',options:{expandPromptTemplates:true}},
  ]);
});

test('manual preview and collapse work below warning threshold without changing history until commit', async()=>{
  const b=make(20), h=mock(b,1000);
  const execute=args=>h.tools.collapse.execute('x',args,null,null,h.ctx);
  assert.equal(h.handlers.context({messages:[]},h.ctx),undefined);
  const preview=await execute({preview:true});
  assert.equal(preview.details.available,true);
  assert.equal(preview.details.throughEventId,'e10');
  assert.equal(preview.details.events.length,10);
  assert.equal(b.length,20);
  // The preview and subsequent model turn may add raw events; the selected cutoff remains fixed.
  b.push(...make(4,21));
  const req=await execute({throughEventId:preview.details.throughEventId,summary:'manual summary'});
  assert.deepEqual(req.details.contextCollapse.ids,preview.details.events.map(e=>e.id));
  const result=h.handlers.turn_end({outcome:'completed',toolResults:[{toolName:'collapse',details:req.details}],entries:[]},h.ctx);
  persist(b,result.entries);
  const s=state(b,b);
  assert.equal(s.records.size,1);
  assert.equal(s.raw.length,14);
  assert.equal(s.records.get('e1').ids.length,10);
  assert.equal(JSON.parse(JSON.parse(recover(b,s,{eventId:'e1'})).data).message.content,'message e1');
});

test('manual preview rejects mixed arguments and safely handles short history or invalid cutoff',async()=>{
  const b=make(11), h=mock(b,0);
  const execute=args=>h.tools.collapse.execute('x',args,null,null,h.ctx);
  assert.equal((await execute({preview:true})).details.available,false);
  assert.match((await execute({preview:true,summary:'no'})).content[0].text,/read-only/);
  assert.match((await execute({summary:'no cutoff'})).content[0].text,/Provide/);
  assert.match((await execute({throughEventId:'unknown',summary:'bad'})).content[0].text,/not requested/);
  assert.equal(b.length,11);
});

test('automatic collapse tells the model to continue and requests only one boundary continuation',async()=>{
  const b=make(20), h=mock(b,170000);
  const warning=h.handlers.context({messages:[]},h.ctx).messages[0].content;
  assert.match(warning,/Without asking the user/);
  assert.match(warning,/Do not send a final response/);
  const result=await h.tools.collapse.execute('x',{throughEventId:'e10',summary:'next: resume work'},null,null,h.ctx);
  assert.match(result.content[0].text,/before the next model step/);
  assert.match(result.content[0].text,/Continue the original task/);
  const out=h.handlers.turn_end({outcome:'completed',toolResults:[{toolName:'collapse',details:result.details}],entries:[]},h.ctx);
  assert.equal(out.continue,true);
  persist(b,out.entries);
  assert.equal(h.handlers.turn_end({outcome:'completed',toolResults:[],entries:[]},h.ctx),undefined);
  assert.equal(h.handlers.turn_end({outcome:'aborted',toolResults:[],entries:[]},h.ctx),undefined);
});

test('Pi context-edit contract accepts a wrapped summary and null omissions for 251 events',()=>{
  const b=make(261), snapshot=structuredClone(b);
  const p=plan(state(b,b));
  assert.equal(p.ids.length,251);
  assert.throws(()=>validateDraft({type:'context_edit',targetId:p.anchorId,replacement:'invalid bare string'}),/replacement must be null/);
  const drafts=collapseDraft(p,'summary for 251 events');
  assert.equal(drafts.length,252);
  assert.deepEqual(drafts.filter(e=>e.type==='context_edit' && e.replacement!==null).map(e=>e.targetId),[p.anchorId]);
  assert.match(drafts.find(e=>e.targetId===p.anchorId).replacement.content,/summary for 251 events/);
  assert.equal(drafts.filter(e=>e.type==='context_edit' && e.replacement===null).length,250);
  persist(b,drafts);
  assert.deepEqual(b.slice(0,261),snapshot);
  const s=state(b,b);
  assert.equal(s.raw.length,10);
  assert.equal(s.records.get(p.anchorId).ids.length,251);
  assert.equal(JSON.parse(JSON.parse(recover(b,s,{eventId:'e1'})).data).message.content,'message e1');
});

test('a lost commit warns once and never requests another summary, even after reload', async()=>{
  const b=make(25), h=mock(b,170000);
  const call=(host,args)=>host.tools.collapse.execute('x',args,null,null,host.ctx);
  const req=await call(h,{throughEventId:'e15',summary:'pending'});
  assert.equal(req.details.status,'requested');
  assert.equal((await call(h,{throughEventId:'e15',summary:'same batch'})).details.status,'pending');
  // As on a host that cannot commit the structural boundary, the tool result
  // exists even though turn_end did not append anything.
  b.push(message('lost','toolResult',{toolName:'collapse',toolCallId:'abc',details:req.details}));
  const warning=h.handlers.context({messages:[]},h.ctx).messages[0].content;
  assert.match(warning,/not persisted.*Do not retry/);
  assert.equal(h.handlers.context({messages:[]},h.ctx),undefined);
  assert.equal((await call(h,{throughEventId:'e15',summary:'repeat'})).details.status,'not_applied');
  const reloaded=mock(b,170000);
  assert.equal((await call(reloaded,{throughEventId:'e15',summary:'repeat after reload'})).details.status,'not_applied');
  b.push({type:'compaction',id:'native'}, ...make(20,100));
  assert.match(reloaded.handlers.context({messages:[]},reloaded.ctx).messages[0].content,/Threshold reached/);
});

test('a durable commit clears the guard and permits the next independent collapse', async()=>{
  const b=make(20), h=mock(b,170000), execute=args=>h.tools.collapse.execute('x',args,null,null,h.ctx);
  const req=await execute({throughEventId:'e10',summary:'first'}), result={role:'toolResult',toolName:'collapse',details:req.details};
  b.push({type:'message',id:'saved-tool-result',message:result});
  const out=h.handlers.turn_end({outcome:'completed',toolResults:[result],entries:[]},h.ctx);
  persist(b,out.entries);
  b.push(...make(20,100));
  const w=h.handlers.context({messages:[]},h.ctx).messages[0].content;
  assert.match(w,/Threshold reached/);
  const p=await execute({preview:true});
  assert.equal((await execute({throughEventId:p.details.throughEventId,summary:'second'})).details.status,'requested');
});
