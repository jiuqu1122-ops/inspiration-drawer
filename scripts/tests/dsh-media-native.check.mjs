import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readMedia, verifyMedia, mediaEnvironment } from '../../src-tauri/harness-host/dsh-media-native.mjs';
import { downloadMediaAsset, verifyHarnessMediaRuntime } from '../build-harness-media-runtime.mjs';

const windows=process.platform==='win32'&&process.arch==='x64';
const runtime=resolve(process.env.DRAWER_MEDIA_RUNTIME??'src-tauri/target/harness-media-v1/media-runtime');
const base=resolve(process.env.DRAWER_MEDIA_TEST_BASE??'src-tauri/target/media-read-tests');
let root,output,env;
const accountId='a'.repeat(64);
const context=()=>({root,outputDirectory:output,nativeRuntime:runtime,accountId});
before(async()=> {
  if(!windows)return;
  await mkdir(base,{recursive:true});root=await mkdtemp(join(base,'fixture-'));output=join(root,'observations');await mkdir(output);
  env=await mediaEnvironment(runtime);
  const wav=join(root,'speech.wav');
  const script=`$voice=New-Object -ComObject SAPI.SpVoice;$stream=New-Object -ComObject SAPI.SpFileStream;$stream.Open('${wav.replaceAll("'","''")}',3,$false);$voice.AudioOutputStream=$stream;[void]$voice.Speak('The weather is good today. This is a local audio test.');$stream.Close()`;
  execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true});
  execFileSync(env.ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=duration=6:size=320x180:rate=8','-i',wav,
    '-c:v','libopenh264','-b:v','300k','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',join(root,'speech.mp4')],{windowsHide:true});
  for(const [name,source] of [
    ['moving.mp4','testsrc2=duration=8.8:size=320x180:rate=10'],
    ['short.mp4','testsrc2=duration=0.4:size=320x180:rate=25'],
    ['thin.mp4','testsrc2=duration=2:size=16x512:rate=8'],
    ['constant-long.mp4','color=c=navy:duration=145:size=320x180:rate=4'],
  ])execFileSync(env.ffmpeg,['-v','error','-f','lavfi','-i',source,'-c:v','libopenh264','-b:v','180k','-pix_fmt','yuv420p','-an','-y',join(root,name)],{windowsHide:true});
});
after(async()=> {
  if(root&&root.startsWith(base)&&process.env.DRAWER_KEEP_MEDIA_FIXTURES!=='1')await rm(root,{recursive:true,force:true});
  else if(root)console.log(JSON.stringify({mediaFixtureRoot:root}));
});

async function assertContactSheets(result) {
  assert.equal(result.imageCount,result.files.length);assert.equal(result.imageCount,result.contactSheets.length);
  assert.ok(result.imageCount>0&&result.imageCount<=4);assert.ok(result.frames.length<=16);
  assert.equal(result.sampling.sampledFrameCount,result.frames.length);
  assert.equal(result.sampling.representation,'contact_sheets');assert.equal(result.sampling.sceneDetection,false);
  const mapped=[];
  for(let i=0;i<result.contactSheets.length;i++) {
    const sheet=result.contactSheets[i],file=result.files[i];assert.equal(sheet.path,file.path);
    const bytes=await readFile(file.path);assert.ok(bytes.length<=1_350_000);
    assert.equal(bytes.readUInt32BE(16),sheet.width);assert.equal(bytes.readUInt32BE(20),sheet.height);
    assert.ok(sheet.width<=1600&&sheet.height<=1600);assert.ok(sheet.columns<=2&&sheet.rows<=2);
    for(let tile=0;tile<sheet.frames.length;tile++) {
      const member=sheet.frames[tile],frame=result.frames[member.index-1];mapped.push(member.index);
      assert.equal(member.timestampSeconds,frame.timestampSeconds);assert.equal(frame.contactSheetIndex,sheet.index);
      assert.equal(frame.tileIndex,tile+1);assert.notEqual(frame.path,file.path);
      assert.equal(member.row,Math.floor(tile/sheet.columns));assert.equal(member.column,tile%sheet.columns);
    }
  }
  assert.deepEqual(mapped,result.frames.map(frame=>frame.index));
  assert.equal(result.coverage.visualCoverage,'sampled_frames');assert.equal(result.coverage.continuousVideoViewed,false);
}

test('locked runtime is reusable only with its complete ordinary-file/hash closure',{skip:!windows},async()=> {
  const verified=await verifyHarnessMediaRuntime(runtime);
  assert.ok(verified.files>100);assert.ok(verified.bytes>200_000_000);assert.match(verified.manifestSha256,/^[a-f0-9]{64}$/);
  const forged=join(root,'forged-runtime');await mkdir(forged);
  await writeFile(join(forged,'media-runtime.json'),JSON.stringify({version:1,target:'win-x64',files:[]}));
  await assert.rejects(verifyHarnessMediaRuntime(forged),/Unreviewed/);
  await assert.rejects(mediaEnvironment(forged),/Unreviewed/);
});
test('read_media transcribes actual WAV locally through the official alpha.4 worker',{skip:!windows,timeout:120_000},async()=> {
  const result=await readMedia({input:'speech.wav',language:'en'},context());
  assert.equal(result.metadata.kind,'audio');assert.equal(result.coverage.complete,true);assert.equal(result.imageCount,0);
  assert.equal(result.transcription.engine,'SenseVoiceSmall-int8');assert.equal(result.transcription.status,'complete');
  assert.match(result.transcript,/weather is good today/i);assert.match(result.transcript,/local audio test/i);
  assert.equal(result.frames.length,0);assert.ok(result.sourceSha256);
});
test('real voiced MP4 observations are bounded timestamped PNGs and honest partial coverage',{skip:!windows,timeout:120_000},async()=> {
  const result=await readMedia({input:'speech.mp4',startSeconds:0,durationSeconds:2,frameCount:3,transcribe:false},context());
  assert.equal(result.metadata.kind,'video');assert.equal(result.imageCount,3);assert.equal(result.metadata.hasAudio,true);
  assert.equal(result.coverage.complete,false);assert.equal(result.coverage.nextStartSeconds,2);
  const hashes=[];
  for(let index=0;index<3;index++) {
    assert.ok(result.frames[index].timestampSeconds>=0&&result.frames[index].timestampSeconds<2);
    const bytes=await readFile(result.files[index].path);assert.equal(bytes.readUInt32BE(16),320);assert.equal(bytes.readUInt32BE(20),180);
    hashes.push(createHash('sha256').update(bytes).digest('hex'));
  }
  assert.equal(new Set(hashes).size,3);
  assert.equal(result.transcription.status,'not_requested');assert.equal(result.transcript,undefined);
});
test('voiced video returns its real local transcript alongside timestamped visual samples',{skip:!windows,timeout:120_000},async()=> {
  const result=await readMedia({input:'speech.mp4',frameCount:2,language:'en'},context());
  assert.equal(result.imageCount,2);assert.match(result.transcript,/local audio test/i);
  assert.equal(result.coverage.complete,true);assert.equal(result.coverage.visualCoverage,'sampled_frames');
  assert.equal(result.coverage.continuousVideoViewed,false);
});

test('a longer audio track preserves the full transcript and samples only the shorter picture track',{skip:!windows,timeout:120_000},async()=> {
  const input='short-picture-long-audio.mp4';
  execFileSync(env.ffmpeg,['-v','error','-f','lavfi','-i','color=c=red:duration=1:size=128x96:rate=20',
    '-i',join(root,'speech.wav'),'-c:v','mpeg4','-c:a','aac','-y',join(root,input)],{windowsHide:true});
  const result=await readMedia({input,language:'en'},context());
  await assertContactSheets(result);
  assert.equal(result.coverage.complete,true);
  assert.equal(result.metadata.videoRange.endSeconds,1);
  assert.deepEqual(result.coverage.videoSampleWindow,{startSeconds:0,endSeconds:1});
  assert.ok(result.frames.every(frame=>frame.timestampSeconds>=0&&frame.timestampSeconds<1));
  assert.ok(result.transcription.audioSeconds>1);
  assert.match(result.transcript,/local audio test/i);
  const tail=await readMedia({input,startSeconds:1,frameCount:4,language:'en'},context());
  assert.equal(tail.coverage.videoSampleWindow,null);
  assert.equal(tail.coverage.visualCoverage,'no_sampled_frames');
  assert.equal(tail.sampling.representation,'none');
  assert.equal(tail.imageCount,0);
  assert.match(tail.transcript,/local audio test/i);
});

test('missing track duration retains decoded frames when later seeks reach picture EOF',{skip:!windows,timeout:60_000},async()=> {
  const input='unreported-picture-duration.mkv';
  execFileSync(env.ffmpeg,['-v','error','-f','lavfi','-i','color=c=red:duration=1:size=128x96:rate=20',
    '-f','lavfi','-i','sine=duration=5:frequency=440','-c:v','mpeg4','-c:a','pcm_s16le','-y',join(root,input)],{windowsHide:true});
  const result=await readMedia({input,frameCount:4,transcribe:false},context());
  assert.equal(result.metadata.videoRange.endSeconds,null);
  assert.equal(result.coverage.durationSeconds,5);
  assert.equal(result.imageCount,1);
  assert.equal(result.frames[0].index,1);
  assert.equal(result.frames[0].timestampSeconds,0.625);
  assert.equal(result.sampling.maxGapSeconds,4.375);
});

test('adaptive overview returns real labeled contact sheets and keeps legacy explicit observations unchanged',{skip:!windows,timeout:120_000},async()=> {
  const result=await readMedia({input:'moving.mp4',transcribe:false},context());
  assert.equal(result.frames.length,4);assert.equal(result.imageCount,1);assert.equal(result.sampling.strategy,'uniform_midpoints');
  await assertContactSheets(result);
  assert.deepEqual(result.frames.map(frame=>frame.timestampSeconds),[1.1,3.3000000000000003,5.5,7.700000000000001]);
  const sheet=result.contactSheets[0];
  const labelPixels=execFileSync(env.ffmpeg,['-v','error','-i',sheet.path,'-vf','crop=400:32:0:0','-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','-'],{windowsHide:true});
  assert.ok(labelPixels.filter(byte=>byte>220).length>200,'timestamp pixels must be rendered into the real sheet');
  const legacy=await readMedia({input:'moving.mp4',frameCount:4,transcribe:false},context());
  assert.equal(legacy.imageCount,4);assert.deepEqual(legacy.contactSheets,[]);
  assert.equal(legacy.sampling.strategy,'legacy_explicit_midpoints');assert.equal(legacy.sampling.representation,'individual_frames');
  assert.deepEqual(legacy.frames.map(frame=>frame.timestampSeconds),result.frames.map(frame=>frame.timestampSeconds));
  for(let i=0;i<4;i++)assert.equal(legacy.files[i].path,legacy.frames[i].path);
});

test('detail is temporally denser and editing uses endpoints plus paired checkpoints',{skip:!windows,timeout:120_000},async()=> {
  const detail=await readMedia({input:'moving.mp4',samplingMode:'detail',transcribe:false},context());
  assert.equal(detail.frames.length,9);assert.equal(detail.imageCount,3);
  assert.equal(detail.sampling.strategy,'local_uniform_midpoints');await assertContactSheets(detail);
  const editing=await readMedia({input:'moving.mp4',samplingMode:'editing',startSeconds:2,durationSeconds:4,frameCount:8,transcribe:false},context());
  assert.equal(editing.frames.length,8);assert.equal(editing.imageCount,2);
  assert.equal(editing.sampling.strategy,'endpoints_and_checkpoint_pairs');await assertContactSheets(editing);
  assert.deepEqual(editing.frames.map(frame=>frame.timestampSeconds),[2.02,2.75,3.25,3.75,4.25,4.75,5.25,5.9]);
  const override=await readMedia({input:'moving.mp4',samplingMode:'editing',startSeconds:2,durationSeconds:4,frameCount:4,transcribe:false},context());
  assert.equal(override.frames.length,4);assert.equal(override.imageCount,1);await assertContactSheets(override);
  assert.deepEqual(override.frames.map(frame=>frame.timestampSeconds),[2.02,3.75,4.25,5.9]);
});

test('a no-scene-change long clip stays honestly sampled and the next section is explicitly available',{skip:!windows,timeout:120_000},async()=> {
  const first=await readMedia({input:'constant-long.mp4',transcribe:false},context());
  assert.equal(first.frames.length,16);assert.equal(first.imageCount,4);await assertContactSheets(first);
  assert.equal(first.coverage.durationSeconds,120);assert.equal(first.coverage.nextStartSeconds,120);
  assert.equal(first.coverage.complete,false);assert.equal(first.sampling.sceneDetection,false);
  const hashes=await Promise.all(first.frames.map(async frame=>createHash('sha256').update(await readFile(frame.path)).digest('hex')));
  assert.equal(new Set(hashes).size,1,'an unchanged scene must not fabricate visually distinct frames');
  const next=await readMedia({input:'constant-long.mp4',startSeconds:first.coverage.nextStartSeconds,transcribe:false},context());
  assert.equal(next.coverage.startSeconds,120);assert.equal(next.coverage.durationSeconds,25);assert.equal(next.coverage.nextStartSeconds,null);
  assert.ok(next.frames.every(frame=>frame.timestampSeconds>=120&&frame.timestampSeconds<145));await assertContactSheets(next);
});

test('detail and editing default to bounded local sections rather than claiming a long clip was watched',{skip:!windows,timeout:120_000},async()=> {
  for(const [samplingMode,seconds,count] of [['detail',20,16],['editing',30,14]]) {
    const result=await readMedia({input:'constant-long.mp4',samplingMode,transcribe:false},context());
    assert.equal(result.coverage.durationSeconds,seconds);assert.equal(result.coverage.nextStartSeconds,seconds);
    assert.equal(result.frames.length,count);assert.equal(result.coverage.complete,false);await assertContactSheets(result);
  }
});

test('very short and explicitly selected local sections produce bounded real samples',{skip:!windows,timeout:120_000},async()=> {
  const short=await readMedia({input:'short.mp4',samplingMode:'detail',transcribe:false},context());
  assert.equal(short.frames.length,3);assert.ok(short.frames.every(frame=>frame.timestampSeconds>=0&&frame.timestampSeconds<0.4));
  await assertContactSheets(short);
  const shortEditing=await readMedia({input:'short.mp4',samplingMode:'editing',frameCount:4,transcribe:false},context());
  assert.equal(shortEditing.frames.length,4);assert.ok(shortEditing.frames.at(-1).timestampSeconds<=0.36+1e-9);
  await assertContactSheets(shortEditing);
  const first=await readMedia({input:'moving.mp4',samplingMode:'detail',startSeconds:2,durationSeconds:2,transcribe:false},context());
  const next=await readMedia({input:'moving.mp4',samplingMode:'detail',startSeconds:first.coverage.nextStartSeconds,durationSeconds:2,transcribe:false},context());
  assert.equal(first.coverage.nextStartSeconds,4);assert.equal(next.coverage.startSeconds,4);
  assert.equal(next.coverage.nextStartSeconds,6);assert.ok(first.frames.every(frame=>frame.timestampSeconds>=2&&frame.timestampSeconds<4));
  assert.ok(next.frames.every(frame=>frame.timestampSeconds>=4&&frame.timestampSeconds<6));await assertContactSheets(first);await assertContactSheets(next);
});

test('portrait observations retain a readable bounded timestamp strip without a font dependency',{skip:!windows,timeout:120_000},async()=> {
  const result=await readMedia({input:'thin.mp4',samplingMode:'overview',transcribe:false},context());
  await assertContactSheets(result);assert.equal(result.metadata.width,16);assert.equal(result.metadata.height,512);
  assert.ok(result.contactSheets.every(sheet=>sheet.width>=320&&sheet.height<=1600));
});

test('cancelling active contact-sheet composition removes private samples, partial sheets and temporary labels',{skip:!windows,timeout:60_000},async()=> {
  const outputDirectory=join(root,'cancelled-contacts');await mkdir(outputDirectory);
  const controller=new AbortController();let finished=false,sawLabels=false;
  const operation=readMedia({input:'constant-long.mp4',samplingMode:'overview',frameCount:16,transcribe:false},
    {...context(),outputDirectory,signal:controller.signal}).finally(()=>{finished=true;});
  const watcher=(async()=>{
    const deadline=Date.now()+15_000;
    while(!finished&&!controller.signal.aborted&&Date.now()<deadline) {
      for(const entry of await readdir(outputDirectory,{withFileTypes:true}))if(entry.isDirectory()) {
        const files=await readdir(join(outputDirectory,entry.name)).catch(()=>[]);
        if(files.some(name=>name.endsWith('.ppm'))) {
          sawLabels=true;controller.abort(new Error('cancelled contact-sheet fixture'));break;
        }
      }
      await new Promise(done=>setTimeout(done,5));
    }
  })();
  await assert.rejects(operation,/cancelled contact-sheet fixture/);await watcher;
  assert.equal(sawLabels,true);assert.deepEqual(await readdir(outputDirectory),[]);
});
test('local audio edit is re-opened and genuinely decoded',{skip:!windows,timeout:60_000},async()=> {
  const path=join(root,'audio-edit.mp3');
  execFileSync(env.ffmpeg,['-v','error','-i',join(root,'speech.wav'),'-t','2','-af','volume=0.5','-c:a','libmp3lame','-y',path],{windowsHide:true});
  const result=await verifyMedia('audio-edit.mp3',{root,nativeRuntime:runtime});
  assert.equal(result.kind,'audio');assert.equal(result.playable,true);assert.ok(result.duration>=2&&result.duration<2.2);
});
test('Native-bound imported attachments work while model-supplied roots do not',{skip:!windows,timeout:60_000},async()=> {
  const imported=await mkdtemp(join(base,'native-import-'));
  try {
    await copyFile(join(root,'speech.wav'),join(imported,'attachment.wav'));
    await assert.rejects(readMedia({input:join(imported,'attachment.wav'),transcribe:false},context()),/input roots/);
    const result=await readMedia({input:join(imported,'attachment.wav'),transcribe:false},{...context(),inputRoots:[imported]});
    assert.equal(result.metadata.kind,'audio');
    await assert.rejects(readMedia({input:join(imported,'attachment.wav'),root:imported,transcribe:false},context()),/Invalid media arguments/);
  } finally {await rm(imported,{recursive:true,force:true});}
});
test('cancelling active speech preparation removes private partial outputs and never emits a late transcript',{skip:!windows,timeout:60_000},async()=> {
  const outputDirectory=join(root,'cancelled');await mkdir(outputDirectory);
  const controller=new AbortController();
  const operation=readMedia({input:'speech.mp4',frameCount:4,language:'en'},{...context(),outputDirectory,signal:controller.signal});
  const timer=setTimeout(()=>controller.abort(new Error('cancelled active media fixture')),600);
  await assert.rejects(operation,/cancelled active media fixture/);clearTimeout(timer);
  assert.deepEqual(await readdir(outputDirectory),[]);
  await new Promise(done=>setTimeout(done,100));assert.deepEqual(await readdir(outputDirectory),[]);
});
test('shell edit of real video is re-opened and decoded; changed/malformed receipts cannot pass',{skip:!windows,timeout:120_000},async()=> {
  const edited=join(root,'edited.mp4');
  execFileSync(env.ffmpeg,['-v','error','-ss','1','-i',join(root,'speech.mp4'),'-t','1.5','-vf','scale=160:90',
    '-c:v','libopenh264','-b:v','180k','-c:a','aac','-y',edited],{windowsHide:true});
  const value=await verifyMedia('edited.mp4',{root,nativeRuntime:runtime});
  assert.equal(value.playable,true);assert.equal(value.width,160);assert.equal(value.height,90);
  assert.ok(value.duration>=1.4&&value.duration<2);assert.equal(value.hasAudio,true);
  await assert.rejects(verifyMedia('edited.mp4',{root,nativeRuntime:runtime,expectedSha256:'0'.repeat(64)}),/changed/);
  await writeFile(join(root,'fake.mp4'),'not a real video');
  await assert.rejects(verifyMedia('fake.mp4',{root,nativeRuntime:runtime}),/decoder failed/);
});
test('account, input root, linked paths, section limits and pre-cancellation fail before processing',{skip:!windows},async()=> {
  await assert.rejects(readMedia({input:'speech.wav'},{...context(),accountId:undefined}),/account binding/);
  await assert.rejects(readMedia({input:'../outside.wav'},context()),/input roots/);
  for(const args of [{durationSeconds:121},{frameCount:17},{samplingMode:'scenes'},{language:'xx'},{unexpected:true}]) {
    await assert.rejects(readMedia({input:'speech.wav',...args},context()),/Invalid media/);
  }
  await link(join(root,'speech.wav'),join(root,'linked.wav'));
  await assert.rejects(readMedia({input:'linked.wav'},context()),/ordinary media/);
  await rm(join(root,'linked.wav'));
  await symlink(base,join(root,'jump'),'junction');
  await assert.rejects(readMedia({input:'jump/outside.wav'},context()),/Linked media|ENOENT/);
  const stopped=new AbortController();stopped.abort(new Error('fixture stop'));
  await assert.rejects(readMedia({input:'speech.wav'},{...context(),signal:stopped.signal}),/fixture stop/);
});
test('asset cache rejects corruption and hardlinks instead of downloading over them',{skip:!windows},async()=> {
  const cache=join(root,'asset-cache');await mkdir(cache);
  const bytes=Buffer.from('locked asset'),sha256=createHash('sha256').update(bytes).digest('hex');
  const asset={url:'https://example.invalid/never-contact',bytes:bytes.length,sha256};
  const path=join(cache,sha256);await writeFile(path,bytes);
  assert.equal(await downloadMediaAsset(asset,cache),path);
  await writeFile(path,'broken');await assert.rejects(downloadMediaAsset(asset,cache),/hash mismatch/);
  await rm(path);const original=join(root,'linked-cache');await writeFile(original,bytes);await link(original,path);
  await assert.rejects(downloadMediaAsset(asset,cache),/Linked/);
});
