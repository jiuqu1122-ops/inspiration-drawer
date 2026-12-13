import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve, toNamespacedPath } from 'node:path';
import test from 'node:test';
import { inspectCad, verifyCad, cadRuntimePaths } from '../../src-tauri/harness-host/dsh-cad-product.mjs';
import { verifyCadRuntime, prepareHarnessCadRuntime } from '../build-harness-cad-runtime.mjs';

const windows=process.platform==='win32'&&process.arch==='x64';
const nativeRuntime=resolve(process.env.DRAWER_CAD_RUNTIME??'src-tauri/target/harness-cad-v4');
const exec=promisify(execFile);
const fixtureSource=String.raw`
import sys
from pathlib import Path
runtime=Path(sys.executable).resolve().parents[1]
sys.path.insert(0,str(runtime))
from cad_helpers import read_step,write_step,inspect_shape,scale,translate,boolean
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox,BRepPrimAPI_MakeCylinder
from OCP.BRep import BRep_Builder
from OCP.TopoDS import TopoDS_Compound
from OCP.TDocStd import TDocStd_Document
from OCP.TCollection import TCollection_ExtendedString
from OCP.XCAFDoc import XCAFDoc_DocumentTool
from OCP.STEPCAFControl import STEPCAFControl_Writer
from OCP.STEPControl import STEPControl_AsIs
from OCP.TopLoc import TopLoc_Location
from OCP.gp import gp_Trsf,gp_Vec
from OCP.IFSelect import IFSelect_RetDone
root=Path(sys.argv[1])
box=BRepPrimAPI_MakeBox(20,10,5).Shape()
write_step(box,root/'original.step')
write_step(scale(read_step(root/'original.step'),2),root/'scaled.stp')
write_step(boolean(box,BRepPrimAPI_MakeCylinder(2,10).Shape(),'cut'),root/'cut.step')
builder=BRep_Builder();compound=TopoDS_Compound();builder.MakeCompound(compound)
builder.Add(compound,box);builder.Add(compound,translate(box,30,0,0))
write_step(compound,root/'multiple.step')
doc=TDocStd_Document(TCollection_ExtendedString('XCAF'))
tool=XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
assembly=tool.NewShape();part=tool.AddShape(box,False)
tool.AddComponent(assembly,part,TopLoc_Location())
transform=gp_Trsf();transform.SetTranslation(gp_Vec(30,0,0))
tool.AddComponent(assembly,part,TopLoc_Location(transform));tool.UpdateAssemblies()
writer=STEPCAFControl_Writer();assert writer.Transfer(doc,STEPControl_AsIs)
assert writer.Write(str(root/'assembly.step'))==IFSelect_RetDone
`;

async function fixture(t){
  const parent=resolve('src-tauri/target/cad-tests');await mkdir(parent,{recursive:true});
  const home=await mkdtemp(join(parent,'real-')),root=join(home,'workspace'),outputs=join(home,'previews');
  await mkdir(root);await mkdir(outputs);
  t.after(()=>rm(home,{recursive:true,force:true}));
  const runtime=await cadRuntimePaths(nativeRuntime);
  const script=join(root,'fixture.py');await writeFile(script,fixtureSource);
  await exec(runtime.cadPython,['-I','-B',script,root],{windowsHide:true,maxBuffer:1024*1024});
  const base={root,nativeRuntime,outputDirectory:outputs,signal:new AbortController().signal};
  return {home,root,outputs,runtime,base};
}

test('CAD discovery accepts the drive-prefixed resource path supplied by Windows Native',{skip:!windows},async()=>{
  const namespaced = toNamespacedPath(nativeRuntime);
  assert.notEqual(namespaced,nativeRuntime);
  assert.deepEqual(await cadRuntimePaths(namespaced),await cadRuntimePaths(nativeRuntime));
});

test('locked CAD runtime preserves the complete ordinary payload and refuses canonical build output',{skip:!windows},async()=>{
  const manifest=await verifyCadRuntime(join(nativeRuntime,'cad-runtime'));
  assert.ok(manifest.files.some(file=>file.path.includes('OCP.cp312-win_amd64.pyd')));
  assert.ok(manifest.files.some(file=>file.path==='licenses/OCCT-EXCEPTION.txt'));
  await assert.rejects(prepareHarnessCadRuntime({output:resolve('src-tauri/resources/h')}),/under src-tauri\/target/);
});

test('actual BRep import, scale, boolean and exported-file reimport have measured geometry and real PNG',{skip:!windows,timeout:120000},async t=>{
  const {root,outputs,base}=await fixture(t);
  const before=await inspectCad({...base,input:join(root,'original.step'),sourceInput:'sha256:original'});
  const after=await inspectCad({...base,input:join(root,'scaled.stp')});
  const cut=await inspectCad({...base,input:join(root,'cut.step')});
  assert.equal(before.sourceInput,'sha256:original');assert.equal(before.valid,true);assert.equal(before.solids,1);
  assert.deepEqual(before.bbox.size,[20,10,5]);assert.ok(Math.abs(before.volume-1000)<1e-6);
  assert.deepEqual(after.bbox.size,[40,20,10]);assert.ok(Math.abs(after.volume-8000)<1e-6);
  assert.ok(cut.valid&&cut.volume<1000&&cut.volume>900);assert.ok(cut.faces>before.faces);
  const png=await readFile(cut.files[0].path);assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(cut.imageCount,1);assert.equal(cut.files[0].width,960);
  const inputBytes=await readFile(join(root,'cut.step'));
  assert.equal(cut.inputSha256,createHash('sha256').update(inputBytes).digest('hex'));
  for(const entry of await readdir(outputs)){await assert.rejects(access(join(outputs,entry,'input.step')));}
});

test('multiple solids and real STEP assemblies are inspected with explicit metadata limitations',{skip:!windows,timeout:120000},async t=>{
  const {root,base}=await fixture(t);
  const multiple=await inspectCad({...base,input:join(root,'multiple.step')});
  const assembly=await inspectCad({...base,input:join(root,'assembly.step')});
  assert.equal(multiple.solids,2);assert.ok(Math.abs(multiple.volume-2000)<1e-6);
  assert.equal(assembly.valid,true);assert.equal(assembly.solids,2);assert.equal(assembly.assemblyDetected,true);
  assert.equal(assembly.assemblyMetadataPreserved,false);assert.match(assembly.warnings.join(' '),/XDE\/STEPCAF/);
});

test('final verification reopens the actual STEP with no preview writes, and rejects malformed or escaping inputs',{skip:!windows,timeout:120000},async t=>{
  const {root,home,base}=await fixture(t);
  const before=await readdir(home);
  const verified=await verifyCad({...base,input:join(root,'scaled.stp')});
  assert.equal(verified.parsed,true);assert.equal(verified.valid,true);assert.deepEqual(verified.files,[]);
  assert.equal(verified.imageCount,0);assert.deepEqual(await readdir(home),before);
  await writeFile(join(root,'broken.step'),'ISO-10303-21; pretend geometry END-ISO-10303-21;');
  await assert.rejects(verifyCad({...base,input:join(root,'broken.step')}),/reject|geometry|parser|STEP/);
  await link(join(root,'original.step'),join(root,'hard.step'));
  await assert.rejects(verifyCad({...base,input:join(root,'hard.step')}),/unlinked/);
  await symlink(root,join(home,'junction'),'junction');
  await assert.rejects(verifyCad({...base,input:join(home,'junction','scaled.stp')}),/outside|Redirected/);
  const controller=new AbortController();controller.abort();
  await assert.rejects(inspectCad({...base,input:join(root,'scaled.stp'),signal:controller.signal}),{name:'AbortError'});
});
