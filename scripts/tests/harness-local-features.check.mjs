import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repo=resolve(dirname(fileURLToPath(import.meta.url)),'..','..');
const stage=process.env.DRAWER_MIGRATION_RUNTIME;
const script=join(stage || join(repo,'src-tauri','harness-host'),'features-host.mjs');
const node=join(stage || join(repo,'src-tauri','resources','chat-harness','runtime'),'node.exe');
test('local feature process: isolated approval, project instructions and unknown operations; never asks for a provider', {skip:process.platform!=='win32',timeout:30_000}, async t=>{
 const dir=await mkdtemp(join(tmpdir(),'drawer-migration-'));
 await writeFile(join(dir,'AGENTS.md'),'# Fixture\nUse the fixture colors.\n');
 const worker=spawn(node,[script,join(dir,'harness')], {stdio:['pipe','pipe','pipe'],windowsHide:true});t.after(()=>worker.kill());
 const lines=createInterface({input:worker.stdout})[Symbol.asyncIterator]();let seq=0;
 async function rpc(operation,rest={}) {const id=String(++seq);worker.stdin.write(JSON.stringify({id,conversationId:'session',operation,...rest})+'\n');const line=await lines.next();assert.ok(!line.done);const reply=JSON.parse(line.value);assert.equal(reply.id,id);assert.ok(!reply.type,'not a model/wallet worker');return reply;}
 const data={callId:'c',toolName:'fixture',messageId:'m'};
 assert.equal((await rpc('approval_review',{...data,allowOnce:true})).result.outcome,'allowed-once');
 assert.equal((await rpc('approval_review',{...data,allowOnce:false})).result.outcome,'rejected');
 assert.ok((await rpc('approval_review',{...data,allowOnce:true,policy:'always'})).error);
 for(const op of ['__proto__','provider','run','mcp_call','job_exec']) assert.ok((await rpc(op)).error);
 const r=await rpc('project_instructions_preview',{root:dir});assert.ok(!r.error,r.error);assert.match(r.result.text,/Use the fixture colors/);assert.equal(r.result.truncated,false);
 assert.ok((await rpc('project_instructions_preview',{root:dir,path:'..'})).error);
 const files=await rpc('project_search',{root:dir,mode:'text',path:'.',query:'fixture colors'});assert.ok(!files.error,files.error);assert.equal(files.result.matches[0].path,'AGENTS.md');
 const schema=await rpc('planning_todo_schema');assert.ok(!schema.error,schema.error);
 const state=await rpc('planning_workspace_sync',{planning:true,goal:'保持原通道'});assert.deepEqual(state.result,{planning:true,goal:'保持原通道'});
 const ask={messageId:'m',callId:'q'};const open=await rpc('interaction_open',{...ask,args:{questions:[{id:'size',question:'尺寸？',options:[{label:'大'},{label:'小'}]}]}});assert.ok(!open.error,open.error);
 const answered=await rpc('interaction_answer',{...ask,interactionId:open.result.interactionId,answers:[{id:'size',selected:['小']}]});assert.ok(!answered.error,answered.error);
 const start=await rpc('work_job_start',{task:'session_stats'});assert.ok(!start.error,start.error);
 const stop=await rpc('work_job_cancel',{jobId:start.result.id});assert.equal(stop.result.status,'killed');
 worker.stdin.end();
});
