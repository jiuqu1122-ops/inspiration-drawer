// Local media understanding: real bounded decoding and the pinned alpha.4 SenseVoice worker.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';

export const mediaToolDefinition = Object.freeze({
  name:'read_media', requiredLevel:'read',
  description:'Inspect real local audio/video with timestamped visual samples and optional local speech transcription. Omit frameCount for bounded adaptive sampling: overview summarizes a section, detail samples a short section densely, editing compares section endpoints and paired checkpoints for cuts/actions. New sampling returns at most 4 labeled contact sheets containing at most 16 real frames. These are sparse observations, never continuous viewing or scene detection. Read at most 120 seconds per call; detail/editing default to short sections, so use coverage.nextStartSeconds to continue. No speech does not mean an unread section is empty. File paths and runtime are supplied by the host.',
  parameters:{type:'object',additionalProperties:false,required:['input'],properties:{
    input:{type:'string',minLength:1,maxLength:4096,description:'Current attachment ID or a file in the bound workspace.'},
    startSeconds:{type:'number',minimum:0,description:'Start of the requested media section, default 0.'},
    durationSeconds:{type:'number',minimum:0.1,maximum:120,description:'Section length: defaults to 120s for overview/audio, 20s for detail, 30s for editing. Check nextStartSeconds for unread portions.'},
    samplingMode:{type:'string',enum:['overview','detail','editing'],description:'Video task: overview=uniform section overview; detail=dense local observations; editing=endpoints and before/after paired checkpoints, without automatic scene detection.'},
    frameCount:{type:'integer',minimum:0,maximum:16,description:'Optional count override, otherwise adaptive by task and section duration. 0 disables visual samples. Legacy explicit 1..4 without samplingMode returns individual frames; new sampling returns labeled contact sheets, at most 4 observation images.'},
    transcribe:{type:'boolean',description:'Transcribe the selected audio section locally, default true.'},
    language:{type:'string',enum:['auto','zh','en','ja','ko','yue'],description:'Speech language, default auto.'},
  }},
});
const MAX_INPUT = 512 * 1024 ** 2;
const MAX_WAV = 4 * 1024 ** 2;
const MAX_FRAMES = 16, MAX_OBSERVATIONS = 4, MAX_LOCAL_IMAGE_BYTES = 40 * 1024 ** 2;
const CONTACT_CELL = 800, CONTACT_LABEL = 32, MAX_CONTACT_BYTES = 1_350_000;
const samplingModes = new Set(['overview','detail','editing']);
const MEDIA_MANIFEST_SHA256='2c83ac37b8df3053eadbf628cd1e52b07989628a9cebfbbdafead6585e496551';
const demuxers = {'.mp4':'mov','.mov':'mov','.m4v':'mov','.m4a':'mov','.3gp':'mov','.3g2':'mov',
  '.mkv':'matroska','.mka':'matroska','.webm':'matroska','.avi':'avi','.wmv':'asf','.wma':'asf','.flv':'flv',
  '.mpg':'mpeg','.mpeg':'mpeg','.m2ts':'mpegts','.mts':'mpegts','.wav':'wav','.mp3':'mp3','.flac':'flac',
  '.aac':'aac','.ogg':'ogg','.opus':'ogg','.aif':'aiff','.aiff':'aiff'};
const languages = new Set(['auto','zh','en','ja','ko','yue']);
const beneath = (root,path)=> { const rel=relative(root,path); return rel!=='' && rel!=='..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); };
const normal = path => path.startsWith('\\\\?\\') ? path.slice(4) : path;
function fail(message,code='MEDIA_INPUT_INVALID') { return Object.assign(new Error(message),{code}); }
async function directory(input,create=false) {
  if (typeof input!=='string' || !isAbsolute(input)) throw fail('A Native-bound absolute directory is required.');
  const path=resolve(normal(input)),parent=dirname(path);
  if (parent!==path) await directory(parent,create);
  let info;
  try {info=await lstat(path);} catch(error) {
    if(error.code!=='ENOENT'||!create) throw error;
    await mkdir(path); info=await lstat(path);
  }
  if (!info.isDirectory() || info.isSymbolicLink() || normal(await realpath(path)).toLowerCase()!==path.toLowerCase()) throw fail('Linked media directories are unavailable.');
  return path;
}
async function file(input,root,allowEmpty=false) {
  const path=resolve(root,normal(input));
  if(!beneath(root,path) || path.includes('\0')) throw fail('Media file is outside the Native-bound directory.');
  await directory(dirname(path));
  const info=await lstat(path);
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||(!allowEmpty&&info.size===0)||info.size>MAX_INPUT) throw fail('A bounded, ordinary media file is required.');
  return {path,info};
}
async function shaFile(path,signal) {
  const hash=createHash('sha256'); for await(const bytes of createReadStream(path)) {signal?.throwIfAborted();hash.update(bytes);} return hash.digest('hex');
}
async function snapshot(source,destination,signal) {
  const input=await open(source.path,'r');let output;
  try {
    const before=await input.stat();
    if(!before.isFile()||before.nlink!==1||before.dev!==source.info.dev||before.ino!==source.info.ino
      ||before.size!==source.info.size||before.mtimeMs!==source.info.mtimeMs)throw fail('Media changed before admission.','MEDIA_CHANGED');
    output=await open(destination,'wx');let size=0;const hash=createHash('sha256');
    for await(const bytes of input.createReadStream({start:0,autoClose:false})) {
      signal?.throwIfAborted();size+=bytes.length;if(size>before.size||size>MAX_INPUT)throw fail('Media changed during admission.','MEDIA_CHANGED');
      hash.update(bytes);let offset=0;
      while(offset<bytes.length){const result=await output.write(bytes,offset,bytes.length-offset);if(result.bytesWritten<1)throw fail('Media snapshot write did not complete.');offset+=result.bytesWritten;}
    }
    const after=await input.stat(),named=await lstat(source.path);
    if(size!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs
      ||named.isSymbolicLink()||named.nlink!==1||named.dev!==before.dev||named.ino!==before.ino)throw fail('Media changed during admission.','MEDIA_CHANGED');
    return hash.digest('hex');
  } finally {await output?.close();await input.close();}
}
function environment(extra={}) {
  const env={}; for(const key of ['SystemRoot','WINDIR','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA']) if(process.env[key]) env[key]=process.env[key];
  return {...env,...extra};
}
async function run(executable,args,{signal,timeoutMs=45_000,cwd}={}) {
  signal?.throwIfAborted();
  const combined=AbortSignal.any([signal??new AbortController().signal,AbortSignal.timeout(timeoutMs)]);
  return await new Promise((done,reject)=> {
    const child=spawn(executable,args,{cwd,env:environment(),windowsHide:true,shell:false,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='',failed;
    const stop=()=> { failed=combined.reason??fail('Media operation stopped.','MEDIA_ABORTED'); child.kill(); };
    combined.addEventListener('abort',stop,{once:true}); if(combined.aborted)stop();
    child.stdout.on('data',bytes=> {
      if(failed)return;
      if(Buffer.byteLength(stdout)+bytes.length>128*1024){failed=fail('Media metadata exceeds its byte budget.');child.kill();}
      else stdout+=bytes.toString();
    });
    child.stderr.on('data',bytes=> {stderr=(stderr+bytes.toString()).slice(-12_000);});
    child.once('error',error=> {combined.removeEventListener('abort',stop);reject(error);});
    child.once('close',code=> {combined.removeEventListener('abort',stop); if(failed)reject(failed);
      else if(code!==0)reject(fail(`Media decoder failed: ${stderr.slice(-1500)}`,'MEDIA_DECODE_FAILED'));
      else done(stdout);});
  });
}
function inputOptions(path) {
  const demuxer=demuxers[extname(path).toLowerCase()];
  if(!demuxer)throw fail('This media container has no enabled decoder.','MEDIA_FORMAT_UNAVAILABLE');
  return ['-v','error','-max_alloc','67108864','-threads','1','-protocol_whitelist','file','-format_whitelist',demuxer,'-f',demuxer,
    ...(demuxer==='mov'?['-enable_drefs','0','-use_absolute_path','0']:[])];
}
async function runtimePaths(runtime, speech=false,signal) {
  signal?.throwIfAborted();
  runtime=await directory(runtime);
  const manifestFile=await file('media-runtime.json',runtime);
  if(manifestFile.info.size>4*1024**2)throw fail('Media manifest is too large.','MEDIA_RUNTIME_INVALID');
  const manifestBytes=await readFile(manifestFile.path);
  if(createHash('sha256').update(manifestBytes).digest('hex')!==MEDIA_MANIFEST_SHA256)throw fail('Unreviewed media runtime manifest.','MEDIA_RUNTIME_INVALID');
  const manifest=JSON.parse(manifestBytes.toString('utf8'));
  if(manifest.version!==1||manifest.target!=='win-x64'||!Array.isArray(manifest.files)||manifest.files.length>10_000)throw fail('Invalid bundled media runtime.','MEDIA_RUNTIME_INVALID');
  const seen=new Set();
  for(const entry of manifest.files) {
    signal?.throwIfAborted();
    if(typeof entry.path!=='string'||entry.path.includes('\\')||entry.path.split('/').some(p=>!p||p==='.'||p==='..')
      ||!Number.isSafeInteger(entry.bytes)||entry.bytes<0||!/^[a-f0-9]{64}$/.test(entry.sha256)||seen.has(entry.path.toLowerCase()))throw fail('Invalid media runtime member.','MEDIA_RUNTIME_INVALID');
    seen.add(entry.path.toLowerCase());
    if(entry.path.startsWith('ffmpeg/bin/') || (speech && (entry.path.startsWith('models/')||entry.path.startsWith('node_modules/')))) {
      const value=await file(entry.path,runtime,true);
      if(value.info.size!==entry.bytes||await shaFile(value.path,signal)!==entry.sha256)throw fail('Bundled media runtime checksum mismatch.','MEDIA_RUNTIME_INVALID');
    }
  }
  const required=['ffmpeg/bin/ffmpeg.exe','ffmpeg/bin/ffprobe.exe',...(speech?['models/model.int8.onnx','models/tokens.txt','models/silero_vad.onnx',
    'node_modules/@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/lib/worker.js']:[])];
  if(required.some(path=>!seen.has(path)))throw fail('Bundled media tools or speech model are missing.','MEDIA_RUNTIME_UNAVAILABLE');
  return {root:runtime,ffmpeg:join(runtime,'ffmpeg/bin/ffmpeg.exe'),ffprobe:join(runtime,'ffmpeg/bin/ffprobe.exe'),
    worker:join(runtime,'node_modules/@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/lib/worker.js'),
    model:join(runtime,'models/model.int8.onnx'),tokens:join(runtime,'models/tokens.txt'),vad:join(runtime,'models/silero_vad.onnx')};
}
export async function mediaEnvironment(nativeRuntime,{signal}={}) {
  const tools=await runtimePaths(nativeRuntime,false,signal);
  return {ffmpeg:tools.ffmpeg,ffprobe:tools.ffprobe,speechEngine:'SenseVoiceSmall-int8',
    maxReadSeconds:120,maxVideoFrames:MAX_FRAMES,maxObservationImages:MAX_OBSERVATIONS,
    framesPerContactSheet:4,samplingModes:[...samplingModes],localOnly:true};
}
async function probe(path,tools,signal) {
  const output=await run(tools.ffprobe,[...inputOptions(path),'-show_entries',
    'format=duration,start_time,format_name,size:stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,sample_rate,channels,start_time,duration:stream_disposition=attached_pic','-of','json',path],{signal,timeoutMs:15_000});
  const value=JSON.parse(output),streams=Array.isArray(value.streams)?value.streams:[];
  const video=streams.find(stream=>stream.codec_type==='video'&&stream.disposition?.attached_pic!==1),audio=streams.find(stream=>stream.codec_type==='audio');
  const duration=Number(value.format?.duration??video?.duration??audio?.duration);
  if(!video&&!audio||!Number.isFinite(duration)||duration<=0||duration>7*86400)throw fail('Media duration or streams are invalid.');
  if(video&&(!Number.isSafeInteger(video.width)||!Number.isSafeInteger(video.height)||video.width<1||video.height<1
    ||video.width>8192||video.height>8192||video.width*video.height>64*1024**2))throw fail('Video dimensions exceed the decoder budget.');
  const frameRate=video&&[video.avg_frame_rate,video.r_frame_rate].map(rate=>{
    const [numerator,denominator='1']=String(rate??'').split('/');return Number(numerator)/Number(denominator);
  }).find(rate=>Number.isFinite(rate)&&rate>0&&rate<=240);
  return {kind:video?'video':'audio',durationSeconds:duration,format:String(value.format.format_name),bytes:Number(value.format.size),
    streams:streams.slice(0,32),...(video?{width:video.width,height:video.height,videoStreamIndex:video.index,
      videoRange:streamRange(video,value.format,duration),...(frameRate?{videoFrameRate:frameRate}:{})}:{}),
    ...(audio?{audioStreamIndex:audio.index}:{}),hasAudio:Boolean(audio)};
}

// FFmpeg input seeks use time relative to the container start. Some containers
// omit track duration; in that case actual decoder output determines coverage.
function streamRange(stream,format,containerDuration) {
  const offset=Number(stream.start_time)-Number(format?.start_time);
  const begin=Number.isFinite(offset)?offset:0;
  const length=Number(stream.duration);
  return {
    startSeconds:Math.min(containerDuration,Math.max(0,begin)),
    endSeconds:Number.isFinite(length)&&length>0?Math.max(0,Math.min(containerDuration,begin+length)):null,
  };
}

/** Native-only readback; metadata alone never proves that the payload decodes. */
export async function verifyMedia(input,{root,nativeRuntime,signal,expectedSha256}={}) {
  root=await directory(root);const source=await file(input,root),tools=await runtimePaths(nativeRuntime,false,signal);
  const hash=await shaFile(source.path,signal);
  if(expectedSha256!==undefined&&expectedSha256!==hash)throw fail('Media bytes changed before readback.','MEDIA_CHANGED');
  const metadata=await probe(source.path,tools,signal);
  await run(tools.ffmpeg,[...inputOptions(source.path),'-i',source.path,
    ...(metadata.kind==='video'?['-map',`0:${metadata.videoStreamIndex}`,'-frames:v','1','-an']:['-map',`0:${metadata.audioStreamIndex}`,'-t','1','-vn']),'-f','null','-'],{signal,timeoutMs:30_000});
  if(await shaFile(source.path,signal)!==hash)throw fail('Media changed during readback.','MEDIA_CHANGED');
  return {parsed:true,playable:true,kind:metadata.kind,duration:metadata.durationSeconds,format:metadata.format,
    width:metadata.width,height:metadata.height,hasAudio:metadata.hasAudio,sourceSha256:hash};
}
async function transcribe(wav,tools,language,signal) {
  signal?.throwIfAborted();
  const bytes=await readFile(wav);if(bytes.length>MAX_WAV)throw fail('Decoded audio exceeds the 120-second transcription budget.');
  const token=randomBytes(32).toString('hex');
  const config={dataRoot:dirname(wav),model:tools.model,tokens:tools.tokens,vad:tools.vad,threads:2,maxAudioBytes:MAX_WAV,
    precision:'int8',segmentSeconds:30,inferenceTimeoutMs:120_000};
  signal?.throwIfAborted();
  const child=spawn(process.execPath,[tools.worker,JSON.stringify(config)],{cwd:dirname(wav),windowsHide:true,shell:false,
    env:environment({DSH_SPEECH_TOKEN:token,ELECTRON_RUN_AS_NODE:'1'}),stdio:['ignore','pipe','pipe']});
  const stopped=new Promise(done=>child.once('close',done));
  const combined=AbortSignal.any([signal??new AbortController().signal,AbortSignal.timeout(120_000)]);
  let stderr='';child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-8000);});
  const stop=()=>child.kill();combined.addEventListener('abort',stop,{once:true});if(combined.aborted)stop();
  try {
    const ready=await new Promise((done,reject)=> {
      const lines=createInterface({input:child.stdout});
      const timer=setTimeout(()=>reject(fail('Local speech model startup timed out.','MEDIA_ASR_TIMEOUT')),45_000);
      const abort=()=>reject(combined.reason); combined.addEventListener('abort',abort,{once:true});
      const cleanup=()=> {clearTimeout(timer);combined.removeEventListener('abort',abort);lines.close();};
      lines.once('line',line=> {cleanup();try {const value=JSON.parse(line);
        if(!Number.isInteger(value.port)||value.port<1||value.port>65535)throw new Error('Invalid local recognizer handshake.');done(value.port);}catch(error){reject(error);}});
      child.once('error',error=> {cleanup();reject(error);});
      child.once('close',()=> {cleanup();reject(fail(`Local speech model failed: ${stderr.slice(-1500)}`,'MEDIA_ASR_UNAVAILABLE'));});
    });
    const response=await fetch(`http://127.0.0.1:${ready}/transcribe?language=${encodeURIComponent(language)}`,{
      method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'audio/wav','content-length':String(bytes.length)},body:bytes,signal:combined});
    if(!response.ok)throw fail(`Local speech recognition failed (${response.status}).`,'MEDIA_ASR_FAILED');
    const reader=response.body?.getReader();if(!reader)throw fail('Local speech service returned no transcript.');
    let size=0;const chunks=[];
    try {while(true){const next=await reader.read();if(next.done)break;size+=next.value.length;
      if(size>128*1024){await reader.cancel();throw fail('Speech transcript exceeds the response budget.');}chunks.push(next.value);}}
    finally{reader.releaseLock();}
    const text=Buffer.concat(chunks,size).toString('utf8');
    const value=JSON.parse(text);if(typeof value.text!=='string'||!Number.isFinite(value.audioSeconds))throw fail('Invalid local speech transcript.');
    return value;
  } finally {
    combined.removeEventListener('abort',stop);child.kill();let timer;
    try {await Promise.race([stopped,new Promise(done=>{timer=setTimeout(done,5000);})]);} finally {clearTimeout(timer);}
  }
}

export async function readMedia(args,{root,accountId,nativeRuntime,outputDirectory,inputPath,inputRoots=[],signal}={}) {
  if(!/^[a-f0-9]{64}$/.test(accountId??''))throw fail('Native media reading requires an account binding.');
  if(!args||typeof args.input!=='string'||!args.input||args.input.length>4096||Object.keys(args).some(k=>!['input','startSeconds','durationSeconds','frameCount','samplingMode','transcribe','language'].includes(k)))throw fail('Invalid media arguments.');
  const start=args.startSeconds??0,requestedDuration=args.durationSeconds,language=args.language??'auto',mode=args.samplingMode??'overview';
  if(!Number.isFinite(start)||start<0||requestedDuration!==undefined&&(!Number.isFinite(requestedDuration)||requestedDuration<0.1||requestedDuration>120)
    ||!languages.has(language)||!samplingModes.has(mode)
    ||args.transcribe!==undefined&&typeof args.transcribe!=='boolean'||args.frameCount!==undefined&&(!Number.isInteger(args.frameCount)||args.frameCount<0||args.frameCount>MAX_FRAMES))throw fail('Invalid media section or observation count.');
  root=await directory(root);outputDirectory=await directory(outputDirectory,true);
  if(!Array.isArray(inputRoots)||inputRoots.length>8)throw fail('Invalid Native media input roots.');
  const candidate=resolve(root,normal(inputPath??args.input));
  const roots=[root,...await Promise.all(inputRoots.map(value=>directory(value)))];
  const admitted=roots.find(value=>beneath(value,candidate));
  if(!admitted)throw fail('Media file is outside its Native-bound input roots.');
  const source=await file(candidate,admitted),tools=await runtimePaths(nativeRuntime,false,signal);
  signal?.throwIfAborted();
  const work=await mkdtemp(join(outputDirectory,'media-'));let complete=false;
  try {
    const input=join(work,`source${extname(source.path).toLowerCase()}`);const sourceHash=await snapshot(source,input,signal);
    const metadata=await probe(input,tools,signal);
    if(start>=metadata.durationSeconds)throw fail('The requested section starts after the media ends.');
    const legacy=args.frameCount!==undefined&&args.frameCount<=4&&args.samplingMode===undefined;
    const duration=requestedDuration??(metadata.kind==='audio'||legacy||mode==='overview'?120:mode==='detail'?20:30);
    const end=Math.min(metadata.durationSeconds,start+duration),actual=end-start;
    const coverage={startSeconds:start,durationSeconds:actual,sourceDurationSeconds:metadata.durationSeconds,
      complete:start===0&&end>=metadata.durationSeconds-0.001,nextStartSeconds:end<metadata.durationSeconds-0.001?end:null,
      ...(metadata.kind==='video'?{visualCoverage:'sampled_frames',continuousVideoViewed:false}:{})};
    const visualStart=Math.max(start,metadata.videoRange?.startSeconds??start);
    const visualEnd=Math.min(end,metadata.videoRange?.endSeconds??end);
    const visualDuration=Math.max(0,visualEnd-visualStart);
    const adaptive=mode==='overview'?Math.max(4,Math.ceil(visualDuration/7.5))
      :mode==='detail'?Math.max(6,Math.ceil(visualDuration)):Math.max(6,2*Math.ceil(visualDuration/5)+2);
    const count=metadata.kind==='video'&&visualDuration>0?(args.frameCount??Math.min(MAX_FRAMES,Math.max(1,Math.floor(visualDuration*8)),adaptive)):0;
    const strategy=legacy?'legacy_explicit_midpoints':mode==='editing'?'endpoints_and_checkpoint_pairs'
      :mode==='detail'?'local_uniform_midpoints':'uniform_midpoints';
    const endMargin=legacy?0.02:Math.max(0.02,Math.min(visualDuration/2,metadata.videoFrameRate?1/metadata.videoFrameRate:0.1));
    const times=sampleTimes(visualStart,visualDuration,count,legacy?'overview':mode,endMargin),frames=[],files=[],contactSheets=[];
    let imageBytes=0;
    async function sample(timestamp) {
      const index=frames.length+1;
      const path=join(work,`frame-${index}.png`);
      await run(tools.ffmpeg,[...inputOptions(input),'-ss',String(timestamp),'-i',input,'-map',`0:${metadata.videoStreamIndex}`,'-frames:v','1','-an',
        '-t',String(visualEnd-timestamp),'-vf',`scale=w='min(${legacy?1600:800},iw)':h='min(${legacy?1600:800},ih)':force_original_aspect_ratio=decrease`,'-threads','1','-y',path],{signal,cwd:work});
      let info;
      try { info=await ordinaryImage(path); } catch(error) {
        if(error.code==='ENOENT')return; // Successful decode at EOF can yield zero frames.
        throw error;
      }
      imageBytes+=info.size;
      if(imageBytes>MAX_LOCAL_IMAGE_BYTES)throw fail('Video samples exceed the local image byte budget.');
      frames.push({index,timestampSeconds:timestamp,path,width:info.width,height:info.height});
      if(legacy)files.push({path,name:`frame-${index}.png`,bytes:info.size,mediaType:'image/png'});
    }
    for(const timestamp of times)await sample(timestamp);
    if(count&&!frames.length&&!times.includes(visualStart))await sample(visualStart);
    if(metadata.kind==='video') {
      coverage.visualCoverage=frames.length?'sampled_frames':args.frameCount===0?'not_requested':'no_sampled_frames';
      coverage.videoSampleWindow=visualDuration>0?{startSeconds:visualStart,endSeconds:visualEnd}:null;
    }
    if(!legacy) {
      for(let offset=0;offset<frames.length;offset+=4) {
        const page=await contactSheet(frames.slice(offset,offset+4),contactSheets.length+1,work,tools,signal);
        imageBytes+=page.bytes;if(imageBytes>MAX_LOCAL_IMAGE_BYTES)throw fail('Video observations exceed the local image byte budget.');
        for(let tile=0;tile<page.frames.length;tile++)Object.assign(frames[offset+tile],{contactSheetIndex:page.index,tileIndex:tile+1});
        contactSheets.push(page);files.push({path:page.path,name:page.name,bytes:page.bytes,mediaType:page.mediaType});
      }
    }
    let transcript,transcription={status:args.transcribe===false?'not_requested':metadata.hasAudio?'pending':'no_audio'};
    if(metadata.hasAudio&&args.transcribe!==false) {
      const speech=await runtimePaths(nativeRuntime,true,signal),wav=join(work,'speech.wav');
      await run(tools.ffmpeg,[...inputOptions(input),'-ss',String(start),'-i',input,'-map',`0:${metadata.audioStreamIndex}`,'-t',String(actual),'-vn','-ac','1','-ar','16000','-c:a','pcm_s16le','-fflags','+bitexact','-flags:a','+bitexact','-map_metadata','-1','-y',wav],{signal,cwd:work});
      const value=await transcribe(wav,speech,language,signal);transcript=value.text;
      transcription={status:'complete',engine:'SenseVoiceSmall-int8',language,startSeconds:start,audioSeconds:value.audioSeconds,inferenceSeconds:value.inferenceSeconds,noSpeech:!value.text.trim()};
      await rm(wav,{force:true});
    }
    if(count===0&&(!metadata.hasAudio||args.transcribe===false))await verifyMedia(input,{root:work,nativeRuntime,signal,expectedSha256:sourceHash});
    signal?.throwIfAborted();await rm(input,{force:true});complete=true;
    return {source:'dsh-native',nativeTool:'read_media',operation:'media_read',sourceInput:args.input,sourceSha256:sourceHash,
      metadata,coverage,transcription,...(transcript===undefined?{}:{transcript}),frames,files,imageCount:files.length,contactSheets,
      sampling:{mode,strategy,sceneDetection:false,adaptive:args.frameCount===undefined,sampledFrameCount:frames.length,
        observationImageCount:files.length,representation:!frames.length?'none':legacy?'individual_frames':'contact_sheets',
        requestedDurationSeconds:duration,timestampSemantics:'decode_seek_targets',maxGapSeconds:sampleGap(start,end,frames.map(frame=>frame.timestampSeconds)),
        maxFrames:MAX_FRAMES,maxObservationImages:MAX_OBSERVATIONS}};
  } finally {if(!complete)await rm(work,{recursive:true,force:true});}
}
async function ordinaryImage(path) {
  const info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size<16||info.size>4*1024**2)throw fail('Video frame exceeds the image budget.');
  const handle=await open(path,'r');try {const bytes=Buffer.alloc(24);await handle.read(bytes,0,24,0);
    if(!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw fail('The video decoder returned an invalid PNG.');
    const width=bytes.readUInt32BE(16),height=bytes.readUInt32BE(20);
    if(!width||!height||width>1600||height>1600)throw fail('Video observation dimensions exceed their budget.');
    return {size:info.size,width,height};
  } finally {await handle.close();}
}

function sampleTimes(start,duration,count,mode,endMargin) {
  if(!count)return [];
  const clamp=time=>start+Math.max(0,Math.min(duration-endMargin,time));
  if(mode!=='editing'||count<2)return Array.from({length:count},(_,i)=>clamp((i+0.5)*duration/count));
  const times=[Math.min(0.02,duration/4),Math.max(0,duration-endMargin)],pairs=Math.floor((count-2)/2);
  const delta=Math.min(0.25,duration/Math.max(1,pairs+1)/4);
  for(let i=0;i<pairs;i++){const checkpoint=(i+1)*duration/(pairs+1);times.push(checkpoint-delta,checkpoint+delta);}
  if((count-2)%2)times.push(duration/2);
  return times.map(clamp).sort((a,b)=>a-b);
}
function sampleGap(start,end,times) {
  const points=[start,...times,end];return Math.max(...points.slice(1).map((value,index)=>value-points[index]));
}
const DIGITS={
  '0':['111','101','101','101','111'],'1':['010','110','010','010','111'],
  '2':['111','001','111','100','111'],'3':['111','001','111','001','111'],
  '4':['101','101','111','001','001'],'5':['111','100','111','001','111'],
  '6':['111','100','111','101','111'],'7':['111','001','010','010','010'],
  '8':['111','101','111','101','111'],'9':['111','101','111','001','111'],
  ':':['0','1','0','1','0'],'.':['0','0','0','0','1'],' ':['00','00','00','00','00'],
};
function timestampLabel(index,seconds) {
  const millis=Math.round(seconds*1000),hours=Math.floor(millis/3_600_000),minutes=Math.floor(millis/60_000)%60;
  return `${String(index).padStart(2,'0')}  ${String(hours).padStart(2,'0')}:${String(minutes).padStart(2,'0')}:${String(Math.floor(millis/1000)%60).padStart(2,'0')}.${String(millis%1000).padStart(3,'0')}`;
}
// A tiny fixed bitmap font avoids font discovery, external SVG resources and
// user-controlled filter text. The timestamp pixels are part of the real PNG.
function sheetBackground(width,height,frames,columns,cellWidth,cellHeight,signal) {
  const rgb=Buffer.alloc(width*height*3,18),scale=4;
  frames.forEach((frame,tile)=> {
    signal?.throwIfAborted();let x=(tile%columns)*cellWidth+16;const y=Math.floor(tile/columns)*cellHeight+6;
    for(const character of timestampLabel(frame.index,frame.timestampSeconds)) {
      const glyph=DIGITS[character];
      for(let row=0;row<glyph.length;row++)for(let column=0;column<glyph[row].length;column++)if(glyph[row][column]==='1') {
        for(let dy=0;dy<scale;dy++)for(let dx=0;dx<scale;dx++) {
          const at=((y+row*scale+dy)*width+x+column*scale+dx)*3;rgb.fill(244,at,at+3);
        }
      }
      x+=(glyph[0].length+1)*scale;
    }
  });return Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`),rgb]);
}
async function contactSheet(frames,index,work,tools,signal) {
  if(!frames.length||frames.length>4||index>MAX_OBSERVATIONS)throw fail('Invalid contact sheet budget.');
  const sizes=frames.map(frame=>{
    const factor=Math.min(CONTACT_CELL/frame.width,(CONTACT_CELL-CONTACT_LABEL)/frame.height);
    return {width:Math.max(1,Math.floor(frame.width*factor)),height:Math.max(1,Math.floor(frame.height*factor))};
  });
  const cellWidth=Math.max(320,...sizes.map(size=>size.width)),cellHeight=Math.max(...sizes.map(size=>size.height))+CONTACT_LABEL;
  const columns=frames.length===1?1:2,rows=Math.ceil(frames.length/columns),width=columns*cellWidth,height=rows*cellHeight;
  const background=join(work,`contact-sheet-${index}.ppm`),path=join(work,`contact-sheet-${index}.png`);
  const args=['-v','error','-max_alloc','67108864','-threads','1','-protocol_whitelist','file','-f','image2','-pattern_type','none','-i',background];
  for(const frame of frames)args.push('-threads','1','-protocol_whitelist','file','-f','image2','-pattern_type','none','-i',frame.path);
  const filters=[];
  for(let tile=0;tile<frames.length;tile++) {
    const w=sizes[tile].width,h=sizes[tile].height;
    const x=(tile%columns)*cellWidth+Math.floor((cellWidth-w)/2);
    const y=Math.floor(tile/columns)*cellHeight+CONTACT_LABEL+Math.floor((cellHeight-CONTACT_LABEL-h)/2);
    filters.push(`[${tile+1}:v]scale=${w}:${h}:flags=lanczos[tile${tile}]`);
    filters.push(`[${tile===0?'0:v':`stage${tile-1}`}][tile${tile}]overlay=${x}:${y}:shortest=1:format=rgb[stage${tile}]`);
  }
  try {
    await writeFile(background,sheetBackground(width,height,frames,columns,cellWidth,cellHeight,signal),{flag:'wx'});
    let info;
    for(let attempt=0;attempt<5;attempt++) {
      signal?.throwIfAborted();const factor=0.75**attempt;
      const w=Math.max(1,Math.floor(width*factor)),h=Math.max(1,Math.floor(height*factor));
      const graph=[...filters,`[stage${frames.length-1}]scale=${w}:${h}[sheet]`].join(';');
      await run(tools.ffmpeg,[...args,'-filter_complex_threads','1','-filter_complex',graph,'-map','[sheet]',
        '-frames:v','1','-an','-pix_fmt','rgb24','-threads','1','-y',path],{signal,cwd:work});
      const size=(await lstat(path)).size;
      if(size<=MAX_CONTACT_BYTES){info=await ordinaryImage(path);break;}
    }
    if(!info)throw fail('Contact sheet exceeds the observation byte budget.');
    return {index,path,name:`contact-sheet-${index}.png`,bytes:info.size,mediaType:'image/png',width:info.width,height:info.height,columns,rows,
      frames:frames.map((frame,tile)=>({index:frame.index,timestampSeconds:frame.timestampSeconds,row:Math.floor(tile/columns),column:tile%columns}))};
  } finally {await rm(background,{force:true});}
}
