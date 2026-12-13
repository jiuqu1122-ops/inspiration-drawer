// Offline, randomized migration/termination contract. No app DB, account, filesystem attachments or model.
// node --test scripts/tests/dsh-turn-context-final.check.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const entry = process.env.DRAWER_DSH_TURN_RUNTIME
  ? pathToFileURL(join(process.env.DRAWER_DSH_TURN_RUNTIME, 'turn-worker.mjs'))
  : new URL('../../src-tauri/harness-host/turn-worker.mjs', import.meta.url);
const host = createRequire(entry);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const meta = (key,value) => Object.fromEntries(Object.keys(value).filter(k => k !== key).sort().map(k => [k,value[k]]));
const stamp = m => hash([meta('content',m),Object.hasOwn(m,'content'),m.content]);
const name = () => 't_' + randomUUID().replaceAll('-','');
const def = name => ({type:'function',function:{name,description:name,parameters:{type:'object'}}});
const call = (name,args = name === 'finish_task' ? JSON.stringify({summary:randomUUID()}) : '{}') => ({id:randomUUID(),name,arguments:args});
const asHistory = ({id,name,arguments:args}) => ({id,type:'function',function:{name,arguments:args}});
const text = () => randomUUID() + ' 私有文本';
const user = content => ({role:'user',content});
const local = (round,summary,extra = {}) => ({type:'local_final',round,summary,...extra});
const answer = (calls=[],content='') => ({content,toolCalls:calls});

// Preload only in these separate child processes. Probe the real model boundary and committed session,
// never log or send content/URLs to inspect privacy. Tests below compare digests of independent SQLite reads.
if(process.env.DRAWER_QA_PROJECTION_PROBE) {
  const deny = () => { throw Error('Offline fixture'); };
  globalThis.fetch = deny;
  for (const n of ['node:http','node:https']) { const m=host(n); m.get=m.request=deny; }
  host('node:net').Socket.prototype.connect=deny; host('node:tls').connect=deny; host('node:dgram').createSocket=deny;
  const { default:Llm } = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-llm')));
  const { default:Agents } = await import(pathToFileURL(host.resolve('@deepseek-ai/dsh-agent')));
  const create = Agents.prototype.create, register = Llm.prototype.registerAdapter;
  Agents.prototype.create = async function(opts) {
    const h = await create.call(this,opts);
    h.agent.ctx.on('session/event', (s,e) => {
      if (s !== h.agent.session) return;
      if (e.type === 'assistant/message' || e.type === 'tool/result') process.send({
        commit:e.type, usage:e.data.usage !== undefined, hash:hash(e.data.message.content),
      });
    });
    return h;
  };
  Llm.prototype.registerAdapter = function(routes,adapter) {
    const stream = adapter.stream.bind(adapter);
    adapter.stream = async function*(req) {
      const imported = req.messages.filter(m => m.source.kind === 'drawer-approved-context');
      const native = imported.map(({source:{fields,shape},content}) => {
        if (shape === 'absent') return fields;
        const result = shape === 'null' ? null : shape === 'text' ? content[0].text :
          content.map(block => block.type === 'text' ? {type:'text',text:block.text} : block.part);
        return {...fields,content:result};
      });
      process.send({view:native.map(stamp), session:req.sessionId});
      // Exercise the actual admission barrier, not a separate test validator.
      switch(process.env.DRAWER_QA_PROJECTION_PROBE) {
        case 'inject': req={...req,messages:[...req.messages,{role:'user',source:{kind:'other'},content:[]}]}; break;
        case 'drop': req={...req,messages:req.messages.filter(m=>m!==imported[0])}; break;
        case 'reorder': req={...req,messages:[...req.messages].reverse()}; break;
        case 'change': req={...req,messages:req.messages.map(m=>m===imported[0]?{...m,content:[{type:'text',text:'changed'}]}:m)}; break;
      }
      for await (const chunk of stream(req)) {
        // Corrupt only the local text as seen by the official session assembler, after the
        // adapter authenticated the actual tool receipt. A wire-level match alone is not done.
        if(process.env.DRAWER_QA_PROJECTION_PROBE==='alter-commit' && chunk.type==='block-end' && chunk.block.type==='text') {
          yield {...chunk,block:{...chunk.block,text:chunk.block.text+'!'}};
        } else yield chunk;
      }
    };
    return register.call(this,routes,adapter);
  };
} else {
  async function launch(t, messages, { tools=[], sessionId=randomUUID(), probe='observe' }={}) {
    const dir=await mkdtemp(join(tmpdir(),'dsh-private-turn-')), requestId=randomUUID();
    assert.equal(dirname(resolve(dir)),resolve(tmpdir()));
    const env={SYSTEMROOT:process.env.SYSTEMROOT || '',HOME:dir,APPDATA:dir,LOCALAPPDATA:dir,USERPROFILE:dir,DSH_HOME:dir,
      DRAWER_DSH_TURN_RUNTIME:dirname(fileURLToPath(entry)), DRAWER_QA_PROJECTION_PROBE:probe, NODE_NO_WARNINGS:'1'};
    const child=spawn(process.execPath,['--import',import.meta.url,fileURLToPath(entry)],{cwd:dir,env,windowsHide:true,stdio:['pipe','pipe','pipe','ipc']});
    const closed=once(child,'close'); let stderr=''; child.stderr.on('data',d=>{stderr+=d;});
    const audit=[]; child.on('message',m=>audit.push(m));
    const lines=createInterface({input:child.stdout})[Symbol.asyncIterator](); const read=async()=>{const v=await lines.next();assert(!v.done);return JSON.parse(v.value);};
    const send=frame=>child.stdin.write(JSON.stringify({requestId,...frame})+'\n');
    t.after(async()=>{if(child.exitCode===null && child.signalCode===null)child.kill();await closed;await rmdir(dir);});
    send({type:'start',sessionId,messages,tools:tools.map(def)});
    return {requestId,read,send,audit,
      provider: async (round,repeatThreshold)=>assert.deepEqual(await read(),{type:'provider',requestId,round,contextSlots:messages.map((_,i)=>i),
        ...(repeatThreshold !== undefined && {repeatThreshold})}),
      tool: async (round,c)=>assert.deepEqual(await read(),{type:'tool',requestId,round,callId:c.id,name:c.name,arguments:c.arguments}),
      result:(round,result)=>send({type:'result',round,result}),
      receipt:(round,c,output,isError=false)=>send({type:'tool_result',round,callId:c.id,output,isError}),
      async end(ok,round,pattern) {
        const out=await read();
        if(ok) assert.deepEqual(out,{type:'done',requestId,round});
        else { assert.deepEqual(Object.keys(out).sort(),['error','requestId','type']);assert.equal(out.type,'error');assert.equal(out.requestId,requestId);assert.match(out.error,pattern||/./); }
        assert.equal((await closed)[0],ok?0:1);assert.equal(stderr,'');assert.deepEqual(await readdir(dir),[]);return out;
      },
    };
  }
  const opts={timeout:30000};
  test('two fresh workers project the approved SQLite slice, exact role/attachment/tool dependencies and no other session',opts,async t=>{
    const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
    db.exec('CREATE TABLE msgs(seq INTEGER PRIMARY KEY, session TEXT NOT NULL, row TEXT NOT NULL)');
    const insert=db.prepare('INSERT INTO msgs(session,row) VALUES (?,?)'), select=db.prepare('SELECT row FROM msgs WHERE session=? ORDER BY seq');
    const session=randomUUID(), other=randomUUID(), add=(id,row)=>insert.run(id,JSON.stringify(row));
    const load=id=>select.all(id).map(r=>JSON.parse(r.row));
    const lookup=name(), save=name(), c=call(lookup), output={ref:text()}, old=text(), secret=text();
    const image='data:image/png;base64,'+Buffer.from(randomUUID()).toString('base64');
    add(other,user(secret)); add(session,{role:'system',content:text()}); add(session,user(old));
    const initial=load(session), first=await launch(t,initial,{sessionId:session,tools:[lookup,save]});
    await first.provider(1);first.result(1,answer([c]));await first.tool(1,c);first.receipt(1,c,output);await first.provider(2);
    const next=call(save,JSON.stringify({previous:output.ref})), saved={id:text()};
    first.result(2,answer([next]));await first.tool(2,next);first.receipt(2,next,saved);await first.provider(3);
    const response=text();first.result(3,answer([],response));await first.end(true,3);
    // Both sequential calls, including the dependency, actually traversed the official loop,
    // host/native handoff and native receipt; persist only the peer's accepted transcript.
    add(session,{role:'assistant',content:null,tool_calls:[asHistory(c)]});
    add(session,{role:'tool',tool_call_id:c.id,content:JSON.stringify(output)});
    add(session,{role:'assistant',content:'',tool_calls:[asHistory(next)]});
    add(session,{role:'tool',tool_call_id:next.id,content:JSON.stringify(saved)});
    add(session,{role:'assistant',content:response});
    add(session,{role:'developer',content:text()});
    add(session,user([{type:'text',text:old},{type:'image_url',image_url:{url:image,detail:'high'}},
      {type:'image_url',image_url:{url:'https://example.invalid/'+randomUUID(),detail:'low'}}]));
    const rows=load(session);const second=await launch(t,rows,{sessionId:session,tools:[]});await second.provider(1);
    second.result(1,answer([],text()));await second.end(true,1);
    assert.deepEqual(second.audit.filter(m=>m.view).map(m=>m.view),[rows.map(stamp)]);
    assert.deepEqual(first.audit.filter(m=>m.view).map(m=>m.view),Array.from({length:3},()=>initial.map(stamp)));
    assert.deepEqual(second.audit.filter(m=>m.commit).map(m=>m.commit),['assistant/message']); // no replayed tools or fake settlements
    const isolated=await launch(t,load(other),{sessionId:other});await isolated.provider(1);isolated.result(1,answer([],text()));await isolated.end(true,1);
    assert.deepEqual(isolated.audit.filter(m=>m.view).map(m=>m.view),[[stamp(user(secret))]]);
    assert.notEqual(isolated.audit.find(m=>m.view).session,second.audit.find(m=>m.view).session);
  });
  test('old text/function history ending in a tool reply is not replaced with a repeated last user prompt',opts,async t=>{
    const fn=name();
    const rows=[{role:'system',content:text()},user(text()),{role:'assistant',content:null,function_call:{name:fn,arguments:'{ "v" : 1 }'}},
      {role:'function',name:fn,content:text()}];
    const p=await launch(t,rows);await p.provider(1);p.result(1,answer([],text()));await p.end(true,1);
    assert.deepEqual(p.audit.find(m=>m.view).view,rows.map(stamp));
  });
  test('approved surface must survive to the real adapter, unmodified',opts,async t=>{
    for(const probe of ['drop','reorder','change','inject']) await t.test(probe,async t=>{
      const p=await launch(t,[{role:'system',content:text()}, user(text())],{probe});await p.end(false,0,/DSH context/);
    });
    const p=await launch(t,[{role:'tool',tool_call_id:randomUUID(),content:text()},user(text())]);await p.end(false,0,/historical tool/);
  });
  test('authenticated free final step waits for genuine official commit; it never carries provider usage',opts,async t=>{
    const act=name(),p=await launch(t,[user(text())],{tools:[act,'finish_task']});
    const first=call(act),finish=call('finish_task',JSON.stringify({summary:text()})),summary=text();
    await p.provider(1);p.result(1,answer([first,finish]));await p.tool(1,first);p.receipt(1,first,{error:'handled'},true);
    await p.tool(1,finish);p.receipt(1,finish,{summary});await p.provider(2);p.send(local(2,summary));await p.end(true,2);
    const commits=p.audit.filter(m=>m.commit);
    assert.deepEqual(commits.map(m=>m.commit),['assistant/message','tool/result','tool/result','assistant/message']);
    assert.deepEqual(commits.at(-1),{commit:'assistant/message',hash:hash([{type:'text',text:summary}]),usage:false});
  });
  test('matching native local_final is insufficient if the official committed text is different',opts,async t=>{
    const s=text(),c=call('finish_task'),p=await launch(t,[user(text())],{tools:['finish_task'],probe:'alter-commit'});
    await p.provider(1);p.result(1,answer([c]));await p.tool(1,c);p.receipt(1,c,{summary:s});
    await p.provider(2);p.send(local(2,s));await p.end(false,2);
    assert(!p.audit.some(m=>m.commit==='assistant/message' && m.hash===hash([{type:'text',text:s}])));
  });
  test('local_final cannot manufacture a receipt or advance a stale, failed or uncommitted turn',opts,async t=>{
    for(const bad of ['before-provider-result','during-tools','not-last','duplicate-finish','isError','different-summary',
      'wrong-round','wrong-request','invisible','oversize','extra-usage','extra-result','bad-output','extra-output','bad-args','paid-after-finish']) await t.test(bad,async t=>{
      const act=name(),summary=bad==='invisible'?'\u200b':bad==='oversize'?'甲'.repeat(11000):text();
      const p=await launch(t,[user(text())],{tools:[act,'finish_task']});await p.provider(1);
      if(bad==='before-provider-result') {p.send(local(1,summary));return p.end(false,0);}
      const calls=[call(act),call('finish_task')];
      if(bad==='not-last')calls.reverse();
      if(bad==='duplicate-finish')calls.unshift(call('finish_task'));
      if(bad==='bad-args')calls.at(-1).arguments='{}';
      p.result(1,answer(calls));
      if(['bad-args','not-last','duplicate-finish'].includes(bad))return p.end(false,0,/terminal tool declaration/);
      for(const c of calls){
        await p.tool(1,c);
        if(bad==='during-tools') {p.send(local(2,summary));return p.end(false,0);}
        p.receipt(1,c,c.name==='finish_task'?(bad==='bad-output'?summary:bad==='extra-output'?{summary,other:true}:{summary}):{ok:true},bad==='isError');
      }
      if(['invisible','oversize','bad-output','extra-output'].includes(bad)) return p.end(false,0,/terminal tool receipt/);
      await p.provider(2);
      if (bad==='paid-after-finish') {p.result(2,answer([],text()));return p.end(false,0,/paid result/);}
      p.send(local(bad==='wrong-round'?1:2,bad==='different-summary'?summary+' ':summary,
        bad==='extra-result'?{result:answer([],summary)}:bad==='extra-usage'?{usage:{total_tokens:1}}:bad==='wrong-request'?{requestId:name()}:{}));
      const terminal=await p.end(false,0);
      assert(!terminal.error.includes(summary));
    });
  });
  test('a long turn accepts only the committed local summary after its terminal tool',opts,async t=>{
    for(const paid of [false,true]) await t.test(paid?'reject another paid result':'complete locally',async t=>{
      const act=name(),p=await launch(t,[user(text())],{tools:[act,'finish_task']}),summary=text();
      const finalToolRound=20;
      for(let round=1;round<=finalToolRound;round++){
        // The first four identical calls cross 3, the next four cross 5 then 8.
        // Later rounds continue the same chain and must not replay any notice.
        await p.provider(round,round===2 ? 3 : round===3 ? 8 : undefined);
        const calls=Array.from({length:4},(_,i)=>call(round===finalToolRound && i===3?'finish_task':act));
        p.result(round,answer(calls));for(const c of calls){await p.tool(round,c);p.receipt(round,c,c.name==='finish_task'?{summary}:0);}
      }
      const finalRound=finalToolRound+1;
      await p.provider(finalRound);
      if(paid){p.result(finalRound,answer([],text()));await p.end(false,finalRound,/paid result after successful terminal tool/);}
      else {p.send(local(finalRound,summary));await p.end(true,finalRound);}
    });
  });
}
