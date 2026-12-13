import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir,mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
const run=promisify(execFile);
const runtime=resolve(process.env.DRAWER_FILE_RUNTIME??'src-tauri/target/runtime-v2-files-media-cad-validation/chat-harness/runtime');
const {handleFileProduct}=await import(pathToFileURL(join(runtime,'dsh-file-product.mjs')));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const q=value=>`'${value.replaceAll("'","''")}'`;

test('staged generic catalog, real CAD/media observations and native readbacks share one file pipeline',
  {skip:process.platform!=='win32',timeout:180_000},async()=>{
    const parent=resolve('src-tauri/target/native-file-integration');await mkdir(parent,{recursive:true});
    const home=await mkdtemp(join(parent,'pipeline-')),root=join(home,'workspace'),temp=join(home,'private-temp');
    await mkdir(root);await mkdir(temp);
    // Match AppData's current-user FullControl only on these fresh private test directories.
    for(const path of [root,temp])await run('pwsh.exe',['-NoProfile','-NonInteractive','-Command',
      `$p=${q(path)};$i=[System.Security.Principal.WindowsIdentity]::GetCurrent().Name;$a=Get-Acl -LiteralPath $p;$a.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($i,'FullControl','ContainerInherit,ObjectInherit','None','Allow'));Set-Acl -LiteralPath $p -AclObject $a`],{windowsHide:true});
    const previous={TEMP:process.env.TEMP,TMP:process.env.TMP};process.env.TEMP=temp;process.env.TMP=temp;
    const context={directory:join(home,'state'),conversationKey:'b'.repeat(64),signal:new AbortController().signal};
    const base={root,accountId:'a'.repeat(64),primaryRuntime:join(runtime,'primary-runtime'),nativeRuntime:runtime,sandboxMode:'workspace-write',supportsImages:true};
    let seq=0;
    const execute=(name,args,extra={})=>handleFileProduct({...base,operation:'product_office_execute',name,args,callId:`file-${++seq}`,round:1,
      ...(['inspect_cad','read_media'].includes(name)?{trustedInput:resolve(root,args.input)}:{}),...extra},context);
    try {
      const catalog=await handleFileProduct({...base,operation:'product_office_catalog'},context);
      for(const name of ['present','read','write','run_command','import_attachment','inspect_cad','read_media','read_image'])assert.ok(catalog.tools.some(tool=>tool.name===name),name);
      assert.ok(!catalog.tools.some(tool=>tool.name==='view_image'));
      assert.deepEqual(catalog.tools.find(tool=>tool.name==='read_image').parameters.required,['file_path']);
      const textOnly=await handleFileProduct({...base,operation:'product_office_catalog',supportsImages:false},context);
      assert.ok(!textOnly.tools.some(tool=>['read_image','view_image'].includes(tool.name)));
      await assert.rejects(execute('read_image',{file_path:'test.png'}), /Native conversation owner/);
      await assert.rejects(execute('view_image',{input:'test.png'}), /Native conversation owner/);
      const mediaDefinition=catalog.tools.find(tool=>tool.name==='read_media');
      assert.equal(mediaDefinition.parameters.properties.frameCount.maximum,16);
      assert.deepEqual(mediaDefinition.parameters.properties.samplingMode.enum,['overview','detail','editing']);
      const deps=await execute('load_workspace_dependencies',{});
      assert.ok(deps.cadPython.startsWith(runtime)); assert.ok(deps.ffmpeg.startsWith(runtime));
      await writeFile(join(root,'answer.json'),'{"actual":true}');
      const delivered=await execute('present',{files:[{path:'answer.json'}]});
      assert.equal(await readFile(delivered.files[0].path,'utf8'),'{"actual":true}');
      const script="from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox; from OCP.STEPControl import STEPControl_Writer,STEPControl_AsIs; w=STEPControl_Writer(); w.Transfer(BRepPrimAPI_MakeBox(20,10,5).Shape(),STEPControl_AsIs); w.Write('零件.step')";
      await run(deps.cadPython,['-I','-B','-c',script],{cwd:root,windowsHide:true});
      const cad=await execute('inspect_cad',{input:'零件.step'});
      assert.equal(cad.sourceInput,'零件.step');assert.equal(cad.valid,true);assert.equal(cad.solids,1);assert.ok(Math.abs(cad.volume-1000)<0.001);
      assert.equal(cad.imageCount,1);assert.equal((await readFile(cad.files[0].path)).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
      assert.match(deps.cadUsage,/cad_helpers/);
      await execute('write',{file_path:'edit_cad.py',content:"import sys\nfrom pathlib import Path\nsys.path.insert(0,str(Path(sys.executable).resolve().parents[1]))\nfrom cad_helpers import read_step,write_step,scale\nwrite_step(scale(read_step('零件.step'),2),'修改.step')\n"});
      await execute('run_command',{command:`& ${q(deps.cadPython)} -I -B ${q(join(root,'edit_cad.py'))}`,description:'Scale the actual STEP using the native sandbox'});
      const editedCad=await execute('inspect_cad',{input:'修改.step'});
      assert.equal(editedCad.valid,true);assert.deepEqual(editedCad.bbox.size,[40,20,10]);assert.ok(Math.abs(editedCad.volume-8000)<0.001);
      await run(deps.ffmpeg,['-hide_banner','-loglevel','error','-f','lavfi','-i','testsrc2=size=96x64:rate=5:duration=2',
        '-f','lavfi','-i','sine=frequency=440:duration=2','-c:v','libopenh264','-b:v','200k','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',join(root,'视频.mp4')],{windowsHide:true});
      const media=await execute('read_media',{input:'视频.mp4',frameCount:2,transcribe:false});
      assert.equal(media.sourceInput,'视频.mp4');assert.equal(media.operation,'media_read');assert.equal(media.imageCount,2);
      assert.equal(media.coverage.complete,true);assert.equal(media.coverage.continuousVideoViewed,false);
      assert.notEqual(sha(await readFile(media.files[0].path)),sha(await readFile(media.files[1].path)));
      const editArgs=['-hide_banner','-loglevel','error','-i',join(root,'视频.mp4'),'-t','1','-vf','scale=64:48','-c:v',deps.preferredVideoEncoder,'-b:v','150k','-c:a','aac','-y',join(root,'剪辑.mp4')];
      await execute('run_command',{command:`& ${q(deps.ffmpeg)} ${editArgs.map(q).join(' ')}`,description:'Edit actual video using the native sandbox'});
      const editedMedia=await execute('read_media',{input:'剪辑.mp4',frameCount:1,transcribe:false});
      assert.equal(editedMedia.metadata.width,64);assert.equal(editedMedia.metadata.height,48);assert.ok(editedMedia.metadata.durationSeconds<1.2);
      for(const [kind,path] of [['cad',join(root,'修改.step')],['media',join(root,'剪辑.mp4')]]) {
        const input=JSON.stringify({kind,path,expectedSha256:sha(await readFile(path))});
        const subprocess=await new Promise((done,reject)=> {
          const child=execFile(join(runtime,'node.exe'),[join(runtime,'verify-artifact.mjs')],{windowsHide:true,maxBuffer:256*1024},(error,stdout)=>error?reject(Object.assign(error,{stdout})):done(stdout));
          child.stdin.end(input);
        });
        const verified=JSON.parse(subprocess);assert.equal(verified.parsed,true);assert.equal(verified.observedRevision,JSON.parse(input).expectedSha256);
      }
      const editingSamples=await execute('read_media',{input:'视频.mp4',samplingMode:'editing',frameCount:8,transcribe:false});
      assert.equal(editingSamples.frames.length,8);assert.equal(editingSamples.imageCount,2);
      assert.equal(editingSamples.files.length,2);assert.equal(editingSamples.contactSheets.length,2);
      assert.equal(editingSamples.sampling.strategy,'endpoints_and_checkpoint_pairs');
      assert.equal(editingSamples.coverage.continuousVideoViewed,false);
      assert.equal(editingSamples.sampling.sceneDetection,false);
      assert.deepEqual(editingSamples.contactSheets.flatMap(sheet=>sheet.frames.map(frame=>frame.timestampSeconds)),
        editingSamples.frames.map(frame=>frame.timestampSeconds));
      for(const file of editingSamples.files)assert.equal((await readFile(file.path)).subarray(0,8).toString('hex'),'89504e470d0a1a0a');
      await assert.rejects(execute('read_media',{input:'视频.mp4',frameCount:17}));
      const result=await execute('present',{files:[{path:'修改.step'},{path:'剪辑.mp4'}]});
      assert.equal(result.files.length,2);
      const readOnly=await handleFileProduct({...base,operation:'product_office_catalog',sandboxMode:'read-only'},context);
      assert.ok(readOnly.tools.some(tool=>tool.name==='read_media'));
      assert.ok(!readOnly.tools.some(tool=>['read_image','view_image'].includes(tool.name)));
      assert.ok(!readOnly.tools.some(tool=>tool.name==='import_attachment'));
      if(process.env.DRAWER_LONG_FILE_COMMAND_SMOKE==='1') {
        await execute('run_command',{command:"Start-Sleep -Seconds 56; Set-Content -LiteralPath long-command.txt -Value completed",timeoutMs:65_000,
          description:'Verify an explicit foreground deadline beyond the former 55-second product wrapper'});
        assert.equal((await readFile(join(root,'long-command.txt'),'utf8')).trim(),'completed');
      }
    } finally {Object.assign(process.env,previous);await rm(home,{recursive:true,force:true});}
  });
