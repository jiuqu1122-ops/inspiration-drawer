import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inspectRuntimeSession } from '../../src-tauri/harness-host/features/runtime-session.mjs';

const worker = process.env.DRAWER_REJECTION_TEST_WORKER
  ?? fileURLToPath(new URL('../../src-tauri/harness-host/turn-worker.mjs', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
const domain = config => join(config.root, hash(config.accountId), hash(JSON.stringify(['drawer-runtime-v2', config.accountId, config.conversationId])));
const nativeStart = runtime => ({ runtime,requestId:runtime.runId,sessionId:runtime.conversationId });
const configAt = (root,runId='rejected-html-request') => ({ version:2,root,accountId:'test-account',conversationId:'test-conversation',runId });
const tools = ['write','run_command'].map(name=>({type:'function',function:{name,parameters:{type:'object'}}}));
const reason = '模型提交的工具参数不是完整的 JSON 对象，工具：run_command，参数长度：0 字节。本批工具没有执行，此前已完成的文件保留。';
const rejection = {source:'dsh-native',code:'MODEL_RESULT_REJECTED',message:reason,toolsNotDispatched:true};
function receipt(requestId,toolCalls=[]) {
  return { requestId,content:toolCalls.length?'':'Done',reasoning:'',toolCalls,finishReason:toolCalls.length?'tool_calls':'stop',
    usage:{input_tokens:112,output_tokens:9} };
}
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'drawer-provider-rejection-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}
function peer(t,config,fields={}) {
  const child=spawn(process.execPath,[worker],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  let diagnostics='';child.stderr.on('data',chunk=>{diagnostics+=chunk;});
  const closed=once(child,'close');
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  child.stdin.on('error',()=>{});
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;});
  const send=frame=>child.stdin.write(JSON.stringify({requestId:config.runId,...frame})+'\n');
  send({type:'start',sessionId:config.conversationId,model:'wallet-test',messages:[{role:'user',content:'Continue the existing HTML file.'}],tools,runtime:config,...fields});
  return {child,closed,send,async read(type){const next=await lines.next();assert(!next.done,diagnostics);const frame=JSON.parse(next.value);assert.equal(frame.type,type,JSON.stringify(frame));return frame;}};
}
function journal(config,sql) {
  const db=new DatabaseSync(toNamespacedPath(join(domain(config),'runtime.sqlite3')),{readOnly:true});
  try{return db.prepare(sql).all().map(row=>({...row}));}finally{db.close();}
}
async function jsonlContents(path) {
  let result='';
  for(const item of await readdir(path,{withFileTypes:true})) {
    const file=join(path,item.name);
    if(item.isDirectory())result+=await jsonlContents(file);
    else if(item.name.endsWith('.jsonl'))result+=await readFile(file,'utf8');
  }
  return result;
}

test('known Native rejection settles the exact model, preserves earlier HTML and permits a fresh inspection run', {timeout:30_000},async t=>{
  const root=await fixture(t),config=configAt(root),first=peer(t,config);
  await first.read('provider');
  first.send({type:'result',round:1,result:receipt(config.runId,[{id:'html-write',name:'write',arguments:'{"path":"existing.html"}'}])});
  assert.equal((await first.read('tool')).name,'write');
  const html=join(root,'existing.html');await writeFile(html,'<h1>Earlier actual HTML</h1>');
  first.send({type:'tool_result',round:1,callId:'html-write',isError:false,output:{path:html}});
  assert.equal((await first.read('provider')).round,2);
  first.send({type:'provider_event',round:2,event:{v:2,taskId:'settled-html-task',attemptId:'accepted',sequence:'1',type:'task.accepted',payload:{}}});
  const result=receipt(`${config.runId}.dsh-r2`,[{id:'bad-run-command',name:'run_command',arguments:''}]);
  first.send({type:'provider_rejected',round:2,result,rejection});
  assert.equal((await first.read('error')).error,`MODEL_RESULT_REJECTED: ${reason}`);
  assert.equal((await first.closed)[0],1);
  assert.deepEqual(journal(config,'SELECT round,state FROM model_calls ORDER BY round'),[{round:1,state:'settled'},{round:2,state:'settled'}]);
  const saved=journal(config,'SELECT receipt_json,identity_json FROM model_calls WHERE round=2')[0];
  assert.deepEqual(JSON.parse(saved.receipt_json),{result,rejection});
  assert.deepEqual(JSON.parse(saved.identity_json),{taskId:'settled-html-task',requestId:result.requestId});
  assert.deepEqual(journal(config,'SELECT status,error_code FROM agent_runs'),[{status:'failed',error_code:'MODEL_RESULT_REJECTED'}]);
  assert.deepEqual(journal(config,'SELECT call_id,state FROM tool_executions'),[{call_id:'html-write',state:'settled'}]);
  assert.equal(await readFile(html,'utf8'),'<h1>Earlier actual HTML</h1>');
  assert(!(await jsonlContents(join(domain(config),'sessions'))).includes('bad-run-command'),'Rejected proposal must not enter official assistant/tool execution history');
  assert.deepEqual((await inspectRuntimeSession(nativeStart(config))).models,[]);
  const nextConfig={...config,runId:'inspect-existing-html'},next=peer(t,nextConfig);
  await next.read('provider');next.send({type:'result',round:1,result:receipt(nextConfig.runId)});
  await next.read('done');assert.equal((await next.closed)[0],0);
});

async function rejectedMouse(t,team) {
  const config=configAt(await fixture(t),'mouse-first-turn');
  const messages=[
    {role:'system',content:'Use the approved workspace.'},
    {role:'developer',content:'Respect the reference image.'},
    {role:'user',content:'Model this mouse.'},
  ];
  const fields={messages,delegation:{preset:'standard',team},tools:['create_forma_model','subagent','list_agents']
    .map(name=>({type:'function',function:{name,parameters:{type:'object'}}}))};
  const first=peer(t,config,fields);
  assert.deepEqual((await first.read('provider')).contextSlots,[0,1,2]);
  const create={id:'create-once',name:'create_forma_model',arguments:'{"code":"mouse()"}'};
  first.send({type:'result',round:1,result:receipt(config.runId,[create])});
  assert.equal((await first.read('tool')).callId,create.id);
  const output={modelId:'mouse',version:1,file:'Reference Mouse.glb'};
  first.send({type:'tool_result',round:1,callId:create.id,isError:false,output});
  assert.equal((await first.read('provider')).round,2);
  const failure={...rejection,message:'The model update had empty arguments.'};
  first.send({type:'provider_rejected',round:2,rejection:failure,
    result:receipt(`${config.runId}.dsh-r2`,[{id:'rejected-update',name:'create_forma_model',arguments:''}])});
  assert.equal((await first.read('error')).error,`MODEL_RESULT_REJECTED: ${failure.message}`);
  assert.equal((await first.closed)[0],1);

  // The SDK validates this ordering when it reopens the session in the next process.
  const log=await jsonlContents(join(domain(config),'sessions'));
  const events=log.trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(events.find(event=>event.surfaceOp)?.type,'system/message');
  assert(!log.includes('rejected-update'));
  messages.push(
    {role:'assistant',content:null,tool_calls:[{type:'function',id:create.id,function:{name:create.name,arguments:create.arguments}}]},
    {role:'tool',tool_call_id:create.id,content:JSON.stringify(output)},
    {role:'assistant',content:failure.message},
  );
  const folder=join(domain(config),'sessions','_no-cwd',events[0].id);
  return {config,fields,events,folder,path:join(folder,'session.v4.jsonl')};
}

// Reconstruct only the old first-turn layout. Its native prefix was appended
// directly instead of queued in the next-step inbox. Keep SDK tool references valid.
function legacyLog(events,damage) {
  const [header,...rows]=events;
  const refs=rows.filter(e=>e.type==='user/message'&&e.data.source.kind==='drawer-approved-context').slice(0,-1);
  assert.equal(refs.length,2);
  const rest=rows.filter(e=>!refs.includes(e)&&!(e.type==='agent/inbox/spliced'&&e.data.target==='next-step'));
  const ordered=[...refs,...rest];
  const offsets=new Map(ordered.map((row,index)=>[row.seq,index]));
  for(const event of ordered){
    event.seq=offsets.get(event.seq);
    if(event.sourceEventSeqs)event.sourceEventSeqs=event.sourceEventSeqs.map(seq=>offsets.get(seq));
  }
  if(damage==='foreign prefix')refs[0].data.content[0].text='Unrecognized history';
  if(damage==='broken tool reference')ordered.find(e=>e.type==='tool/result').data.message.toolCallId='foreign-call';
  if(damage==='reference into moved prefix')ordered.find(e=>e.type==='tool/result').sourceEventSeqs=[refs[0].seq];
  const lines=[header,...ordered].map(row=>JSON.stringify(row)+'\n');
  const tail=lines.slice(ordered.findIndex(e=>e.type==='system/message')+2).join('');
  return {raw:lines.join(''),tail};
}

test('a delegated multi-row turn can resume twice after rejecting an empty model update', {timeout:30_000},async t=>{
  for(const mode of ['standard','standard with team','legacy'])await t.test(mode,async t=>{
    const {config,fields,events,folder,path}=await rejectedMouse(t,mode==='standard with team');
    const {messages}=fields;
    const old=mode==='legacy'?legacyLog(events):undefined;
    if(old)await writeFile(path,old.raw);
    for(const [index,question] of ['How did you make this?','Which version was saved?'].entries()){
      const runId=`mouse-followup-${index}`;
      messages.push({role:'user',content:question});
      const next=peer(t,{...config,runId},fields);
      const request=await next.read('provider');
      assert.equal(request.round,1);
      assert.deepEqual(request.contextSlots,messages.map((_,i)=>i));
      const result=receipt(runId);
      next.send({type:'result',round:1,result});
      await next.read('done');
      assert.equal((await next.closed)[0],0);
      messages.push({role:'assistant',content:result.content});
      const backups=(await readdir(folder)).filter(name=>name.endsWith('.bak'));
      assert.deepEqual(backups,old?[`pre-head-${hash(old.raw)}.bak`]:[]);
      if(old){
        assert.equal(await readFile(join(folder,backups[0]),'utf8'),old.raw);
        const log=await readFile(path,'utf8');
        assert(log.includes(old.tail),'All events after the first system prompt retain their original bytes');
        assert.equal(log.trim().split('\n').map(row=>JSON.parse(row)).find(e=>e.surfaceOp)?.type,'system/message');
      }
    }
    assert.deepEqual(journal(config,'SELECT call_id,state FROM tool_executions'),[{call_id:'create-once',state:'settled'}]);
    assert.deepEqual(journal(config,'SELECT status FROM agent_runs ORDER BY rowid').map(row=>row.status),['failed','completed','completed']);
  });
});

test('session head repair refuses unrecognized prefixes and unrelated damage before dispatch', {timeout:30_000},async t=>{
  for(const damage of ['foreign prefix','broken tool reference','reference into moved prefix','conflicting backup'])await t.test(damage,async t=>{
    const {config,fields,events,folder,path}=await rejectedMouse(t,false);
    const {raw}=legacyLog(events,damage);
    await writeFile(path,raw);
    const backup=damage==='conflicting backup'?`pre-head-${hash(raw)}.bak`:undefined;
    if(backup)await writeFile(join(folder,backup),'Different bytes',{flag:'wx'});
    fields.messages.push({role:'user',content:'What was already created?'});
    const next=peer(t,{...config,runId:'must-not-start'},fields);
    try{await next.read('error');}finally{next.child.stdin.end();}
    assert.equal((await next.closed)[0],1);
    assert.equal(await readFile(path,'utf8'),raw);
    assert.deepEqual((await readdir(folder)).filter(name=>/\.(bak|tmp)$/.test(name)),backup?[backup]:[]);
    if(backup)assert.equal(await readFile(join(folder,backup),'utf8'),'Different bytes');
    assert.deepEqual(journal(config,'SELECT run_id FROM agent_runs'),[{run_id:config.runId}]);
  });
});

test('a forged rejected receipt cannot close an unknown model request', {timeout:30_000},async t=>{
  for(const kind of ['source','identity','round','disposition','extra'])await t.test(kind,async t=>{
    const config=configAt(await fixture(t)),p=peer(t,config);await p.read('provider');
    const frame={type:'provider_rejected',round:1,result:receipt(config.runId,[{id:'bad',name:'run_command',arguments:''}]),rejection:{...rejection}};
    if(kind==='source')frame.rejection.source='model';
    if(kind==='identity')frame.result.requestId='foreign-paid-request';
    if(kind==='round')frame.round=2;
    if(kind==='disposition')frame.rejection.toolsNotDispatched=false;
    if(kind==='extra')frame.verified=true;
    p.send(frame);await p.read('error');assert.equal((await p.closed)[0],1);
    assert.equal(journal(config,'SELECT state FROM model_calls')[0].state,'requested');
    assert.equal(journal(config,'SELECT COUNT(*) AS n FROM tool_executions')[0].n,0);
    assert.equal((await inspectRuntimeSession(nativeStart(config))).models[0].blocking,true);
  });
});

test('transport EOF without an authoritative settlement remains unknown', {timeout:15_000},async t=>{
  const config=configAt(await fixture(t)),p=peer(t,config);await p.read('provider');p.child.stdin.end();
  await p.read('error');assert.equal((await p.closed)[0],1);
  assert.equal(journal(config,'SELECT state FROM model_calls')[0].state,'requested');
  assert.equal((await inspectRuntimeSession(nativeStart(config))).models[0].blocking,true);
});
