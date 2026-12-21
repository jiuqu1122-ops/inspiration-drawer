import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { test } from 'node:test';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRhinoNativeMcp } from '../../src-tauri/harness-host/features/rhino-native-mcp.mjs';
import { IDENTITY_SCRIPT, snapshotProgram } from '../../src-tauri/harness-host/features/rhino-native-checkpoint.mjs';
import { materialSnapshot } from '../../src-tauri/harness-host/features/rhino-native-materials.mjs';

const key = '638510000000000000';
const oid = n => '11111111-2222-3333-4444-' + String(n).padStart(12, '0');
const target = { transport: 'official-mcp', owned: true, slotId: 'fixture', pid: 4748, documentId: 71, processToken: key };
const before = { pid: target.pid, documentId: target.documentId, processToken: key, processStartTimeUtcTicks: key,
  documentPath: '', documentModified: true, objectCount: 1 };
const snapshot = { version: 1, documentId: target.documentId, readOnly: true, documentChanged: false, objectCount: 1, objects: [{ id: oid(1) }] };
const result = (stdout, extra = {}) => ({ content: [{ type: 'text', text: JSON.stringify({ payload: { stdout, stderr: '', ...extra } }) }] });
const batch = ids => 'DRAWER_STRUCTURED_GEOMETRY_V1 ' + JSON.stringify({ parts: ids.map(id => ({ id, solid: true, name: 'rim' })) });
const config = (ids, options = {}) => ({ target, mode: 'draft', name: 'run_python', before, snapshot,
  after: { ...before, objectCount: 1 + ids.length }, result: result(JSON.stringify({ createdIds: ids })), confirmed: true, ...options });
const make = (ids, overrides) => materialSnapshot(snapshotProgram, config(ids, overrides));
const injected = '_drawer_assign_matte';

test('only a complete unique script receipt for a changed owned draft can opt into styling', () => {
  const ids = [oid(2), oid(3)];
  const stdout = JSON.stringify({ createdIds: ids });
  for (const text of [stdout, batch(ids), JSON.stringify(stdout).slice(1, -1), JSON.stringify(batch(ids)).slice(1, -1).replaceAll('\\"','\\u0022')]) {
    const code = make(ids, { result: result(text) });
    assert.ok(code.includes(injected));
    assert.ok(code.endsWith(snapshotProgram.slice(snapshotProgram.indexOf('\n_ID_DOC_SNAPSHOT_MARKER='))));
  }
  assert.ok(make(ids,{name:'run_csharp'}).includes(injected));
  const after = config(ids).after;
  for (const override of [
    { mode:'live' }, { target:{...target,owned:false} }, { confirmed:false },
    { signal:AbortSignal.abort() }, { name:'get_context' }, { name:'get_viewport_image' },
    { before:{...before,documentPath:'file.3dm'} }, { after:{...after,documentPath:'file.3dm'} },
    { after:{...after,documentModified:false} }, { after:{...after,processToken:'1111111111111111'} },
    { after:{...after,documentId:72} }, { after:{...after,objectCount:4} }, { after:{...after,pid:2000} },
    { snapshot:{...snapshot,readOnly:false} }, { snapshot:{...snapshot,documentChanged:true} },
    { result:result(stdout,{error:'Failed'}) }, { result:result(stdout,{stderr:'Exception'}) },
    { result:{...result(stdout),isError:true} }, { result:result('some other output\n'+stdout) },
    { result:result(JSON.stringify({createdIds:ids,error:'ignored'})) }, { result:result('{"createdIds":[],"createdIds":'+JSON.stringify(ids)+'}') },
  ]) assert.equal(make(ids,override),snapshotProgram,JSON.stringify(override));
  for (const bad of [[],[oid(1)],[oid(2),oid(2)],['malformed'],['00000000-0000-0000-0000-000000000000']])
    assert.equal(make(bad),snapshotProgram);
});

// Exercise the actual fixed post-step against isolated document/table doubles.
const fixture = `
import sys,copy
from types import SimpleNamespace as N
def rgb(r,g,b): return N(R=r,G=g,B=b,A=255,IsEmpty=False)
def key(n): return '11111111-2222-3333-4444-%012d'%n
class Mat:
    def Dispose(self): pass
class Attr:
    Visible=True
    IsInstanceDefinitionObject=False
    MaterialIndex=-1
    MaterialRefs=N(Count=0)
    MaterialSource=0
    LayerIndex=0
    ColorSource=1
    ObjectColor=rgb(54,78,90)
    def Duplicate(self):return copy.copy(self)
    def Dispose(self):pass
class Table(list):
    @property
    def Count(self):return len(self)
    def Add(self,mat):
        self.append(mat)
        return len(self)-1
class Objects(dict):
    def ModifyAttributes(self,oid,a,silent):
        assert oid != key(1) and silent
        self[oid].Attributes=a
        return True
start=N(ToUniversalTime=lambda:N(Ticks=638510000000000000))
proc=N(Id=4748,StartTime=start)
sys.modules['System.Diagnostics']=N(Process=N(GetCurrentProcess=lambda:proc))
sys.modules['System.Drawing']=N(Color=N(FromArgb=rgb))
sys.modules['Rhino.DocObjects']=N(Material=Mat,ObjectMaterialSource=N(MaterialFromLayer=0,MaterialFromObject=1),
                                  ObjectColorSource=N(ColorFromObject=1,ColorFromLayer=0))
def _id_doc_objects(doc):return doc.Objects.values()
def _id_doc_count(doc):return len(doc.Objects)
def make():
    layers=[N(IsVisible=True,IsDeleted=False,IsLocked=False,IsReference=False,RenderMaterialIndex=-1,
        RenderMaterial=None,Color=rgb(30,70,90)) for _ in range(4)]
    layers[1].RenderMaterialIndex=5
    layers[2].RenderMaterial=N()
    layers[3].Color=rgb(100,120,140)
    objs=Objects()
    for n in range(1,19):
        geo=N(GetType=lambda:N(FullName='Rhino.Geometry.Brep'),IsSolid=True,IsValid=True)
        objs[key(n)]=N(Id=key(n),IsDeleted=False,IsReference=False,IsLocked=False,IsHidden=False,Attributes=Attr(),Geometry=geo)
    objs[key(4)].Attributes.ColorSource=0
    objs[key(5)].Attributes.ObjectColor=rgb(0,0,0)
    objs[key(6)].Attributes.MaterialIndex=4
    objs[key(7)].Attributes.MaterialSource=1
    objs[key(8)].Attributes.MaterialRefs=N(Count=1)
    objs[key(9)].IsHidden=True
    objs[key(10)].IsLocked=True
    objs[key(11)].Geometry.IsSolid=False
    objs[key(12)].Attributes.LayerIndex=1
    objs[key(13)].Attributes.LayerIndex=2
    objs[key(14)].Attributes.LayerIndex=3
    objs[key(14)].Attributes.ColorSource=0
    objs[key(15)].IsReference=True
    objs[key(16)].Attributes.IsInstanceDefinitionObject=True
    objs[key(17)].Geometry.GetType=lambda:N(FullName='Rhino.Geometry.Curve')
    objs[key(18)].Attributes.Visible=False
    return N(Objects=objs,Layers=layers,Materials=Table([N(Name='Matte #364E5A')]),Views=N(Redraw=lambda:None),
        Modified=True,Path='',RuntimeSerialNumber=71)
def run(doc):
    exec(code,dict(globals(),__rhino_doc__=doc))
    return [obj.Attributes.MaterialIndex for obj in doc.Objects.values()]
code=sys.stdin.read()
doc=make()
expected=[-1,1,1,2,-1,4]+[-1]*12
assert run(doc)==expected,run(doc)
assert doc.Materials.Count==3
assert doc.Materials[1].Name=='Matte #364E5A 2' and doc.Materials[2].Name=='Matte #1E465A'
assert doc.Materials[1].Shine==0.0 and doc.Materials[1].DiffuseColor.R==54
assert run(doc)==expected and doc.Materials.Count==3
for change in ('new','removed','renamed','modified','switched','process','error'):
    doc=make()
    if change=='new':doc.Objects[key(98)]=doc.Objects[key(2)]
    if change=='removed':del doc.Objects[key(1)]
    if change=='renamed':doc.Path='other.3dm'
    if change=='modified':doc.Modified=False
    if change=='switched':doc.RuntimeSerialNumber=77
    if change=='process':proc.Id=3284
    if change=='error':doc.Materials.Add=lambda mat:1/0
    run(doc)
    assert doc.Materials.Count==1 and doc.Objects[key(2)].Attributes.MaterialIndex==-1,change
    proc.Id=4748
`;

test('new colored solids share actual named matte materials and existing user attributes remain intact', () => {
  const ids = Array.from({length:17},(_,i)=>oid(i+2));
  const code = make(ids, { result:result(batch(ids)) });
  const input = code.slice(code.indexOf('def '+injected), code.indexOf('\n_ID_DOC_SNAPSHOT_MARKER='));
  const worker = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c',fixture], { encoding:'utf8', input });
  assert.equal(worker.status,0,worker.stderr || String(worker.error));
});

test('adapter runs the exact script once, styles only its confirmed additions and keeps the usual checkpoint', async t => {
  const home = await mkdtemp(join(tmpdir(),'rhino-materials-'));
  t.after(() => rmdir(home));
  const slot = { pid:target.pid, slotId:target.slotId, port:7600, adopted:false, version:'9' };
  const calls = [];
  const objects = [];
  let spawned = false;
  const raw = payload => ({content:[{type:'text',text:JSON.stringify({payload})}]});
  const command = 'build_a_part()';
  function route({method,params}) {
    if (method === 'initialize') return {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'rhino-mcp-router',version:'fixture'}};
    if (method === 'tools/list') return {tools:[{name:'run_python',inputSchema:{type:'object',properties:{script:{type:'string'}}}}]};
    if (method !== 'tools/call') return {};
    const { name,arguments:args } = params;
    if (name === 'list_slots') return raw(spawned ? [slot] : []);
    if (name === 'spawn_slot') { spawned = true; return raw(slot); }
    assert.equal(name,'run_python');
    const script = args.script;
    if (script === IDENTITY_SCRIPT) return result('DRAWER_RHINO_IDENTITY_V1 '+JSON.stringify({
      ...before,objectCount:objects.length,documentModified:!!objects.length,
    }));
    if (script === command) {
      calls.push('command');
      objects.push({id:oid(objects.length+1)});
      return result(JSON.stringify({createdIds:[objects.at(-1).id]}));
    }
    if (script.includes('DRAWER_RHINO_CHECKPOINT_V1')) {
      calls.push('checkpoint');
      return result('DRAWER_RHINO_CHECKPOINT_V1 '+JSON.stringify({
        sourceState:{pid:slot.pid,processToken:key,documentId:target.documentId}, files:[{}],
        readback:{verified:true,objectCount:objects.length,objects},
      }));
    }
    calls.push(script.includes(injected) ? 'styled' : 'snapshot');
    return result('INSPIRATION_DOCUMENT_GEOMETRY_V1:'+JSON.stringify({
      ...snapshot,units:'Millimeters',tolerance:0.001,objectCount:objects.length,objects,
    }));
  }
  const api = await createRhinoNativeMcp({mode:'draft',routerPath:process.execPath,home,workingDirectory:home,
    version:'9',bootstrapDelayMs:1}, {transportFactory:()=>({
    async start(){}, async close(){this.onclose?.();},
    async send(frame) {
      if (frame.id == null) return;
      this.onmessage({jsonrpc:'2.0',id:frame.id,result:route(frame)});
    },
  })});
  const born = await api.spawnDraft('birth');
  assert.equal(born.outcome,'completed');
  const args = {name:'run_python',operationId:'build',target:born.target,args:{script:command}};
  const done = await api.call(args);
  assert.equal(done.outcome,'completed');
  assert.equal(done.checkpoint.outcome,'completed');
  assert.equal(done.afterSnapshot.objectCount,1);
  await api.call(args);
  assert.deepEqual(calls,['snapshot','command','styled','checkpoint']);
});
