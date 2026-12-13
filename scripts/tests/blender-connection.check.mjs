import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { blenderEndpoint, createBlenderConnection, pingBlender } from '../../src-tauri/harness-host/features/blender-connection.mjs';

const local = { transport: 'stdio', command: 'C:\\Tools\\python.exe', args: ['-m', 'blender_mcp'],
  env: { BLENDER_HOST: 'localhost', BLENDER_PORT: '9876' } };
const endpoint = blenderEndpoint(local);
const signal = () => new AbortController().signal;
const noLaunch = () => { throw new Error('unexpected launch'); };

test('only configured local Blender adapters use lifecycle management', () => {
  assert.deepEqual(endpoint, { host: '127.0.0.1', port: 9876 });
  assert.equal(blenderEndpoint({ ...local, env: { BLENDER_PORT: '9988' } }, {}).port, 9988);
  assert.equal(blenderEndpoint({ ...local, command: 'uvx', args: ['blender-mcp'] }).port, 9876);
  for (const patch of [{ transport:'streamable-http' }, { enabled:false }, { command:'custom.exe' },
    { args:['-m','another_adapter'] }, { env:{BLENDER_HOST:'remote.example'} }, { env:{BLENDER_PORT:'9876x'} }]) {
    assert.equal(blenderEndpoint({ ...local, ...patch }, {}), undefined);
  }
});

test('a live server needs no process discovery', async () => {
  await createBlenderConnection({probe:async ()=>'ready',locate:noLaunch,launch:noLaunch})(endpoint,signal());
});

test('simultaneous requests start a single installed Blender, then reuse it', async () => {
  let starts = 0, loaded = false;
  const connect = createBlenderConnection({
    probe:async () => loaded ? 'ready' : 'closed', locate: async ()=>'fixture.exe',
    launch:async path=>{assert.equal(path,'fixture.exe');starts++;},wait:async()=>{loaded=true;},
  });
  await Promise.all([connect(endpoint,signal()),connect(endpoint,signal()),connect(endpoint,signal())]);
  await connect(endpoint,signal());
  assert.equal(starts,1);
  loaded = false;
  await connect(endpoint,signal());
  assert.equal(starts,2);
});

test('an open scene with a slow add-on is preserved and given time to connect', async () => {
  let count=0;
  const connect = createBlenderConnection({ probe:async()=>++count===4?'ready':'closed',
    locate:async()=>'running',launch:noLaunch,wait:async()=>{} });
  await connect(endpoint,signal());
  assert.equal(count,4);
});

test('missing, busy, unexpected or disconnected endpoints stop before any tool dispatch', async () => {
  for(const [state,path] of [['closed',null],['closed','running'],['busy','running'],['unexpected','running']]) {
    let elapsed=0,launches=0;
    const connect = createBlenderConnection({probe:async()=>state,locate:async()=>path,launch:async()=>launches++,
      now:()=>elapsed,wait:async ms=>{elapsed+=ms;} });
    await assert.rejects(connect(endpoint,signal()),{code:'MCP_SERVER_UNAVAILABLE',outcome:'not_dispatched'});
    assert.equal(launches,0);
  }
});

test('cancellation during discovery never starts Blender or dispatches a tool',async()=>{
  const stop=new AbortController();
  let launches=0;
  const connect=createBlenderConnection({probe:async()=>'closed',locate:async()=>{stop.abort();return 'fixture.exe';},launch:async()=>launches++});
  await assert.rejects(connect(endpoint,stop.signal),{code:'MCP_CANCELLED',outcome:'not_dispatched'});
  assert.equal(launches,0);
});

test('a cancelled waiter cannot cancel another call or duplicate the launch',async()=>{
  const stop=new AbortController();
  let started=0,up=false;
  const connect=createBlenderConnection({probe:async()=>up?'ready':'closed',locate:async()=>'fixture.exe',
    launch:async()=>{started++;stop.abort();},wait:async()=>{up=true;}});
  await Promise.all([assert.rejects(connect(endpoint,stop.signal),{code:'MCP_CANCELLED',outcome:'not_dispatched'}),connect(endpoint,signal())]);
  assert.equal(started,1);
});

test('a split TCP reply is decoded and only a liveness command is sent',async t=>{
  const server=createServer(s=>s.once('data',chunk=>{
    assert.deepEqual(JSON.parse(chunk),{type:'ping',params:{}});
    s.write('{"status":"success",');setImmediate(()=>s.end('"result":{"pong":true}}'));
  }));
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  assert.equal(await pingBlender({host:'127.0.0.1',port:server.address().port},signal()),'ready');
});
