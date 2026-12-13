"""Offline Windows fixture. Run: python -I -B scripts/tests/package-dsh-turn-preview.test.py -v
No compile, npm install, app, worker, network, signing or real output. Uses the local JS parser and the
three generated alpha.4 official JS bundles (their reviewed pins are not relaxed for tests).
The two new binary-runtime manifest constants are configured only in the isolated fixture's
copy of the sealer to describe tiny fake payloads. Production pins and runtime files are untouched.
"""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import struct
import subprocess
import tarfile
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = 'scripts/package-dsh-turn-preview.ps1'
APP = 'inspiration-drawer-dsh-turn-preview'
ID = 'com.inspirationdrawer.harness-workspace'
VERSION = '0.2.3-alpha.4'
CUA_COMMIT = 'da0d9842537f4ce472691d53ad9467eaa5a0b0a8'
CUA_SDK = '10.0.404'
CUA_PATCH = 'edc2f49adfa235efdf6c4751f4f6a9acb6abfb84cd91ba283687bc8ec8cadf69'


def write(p, value):
    p.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(value, dict): value = json.dumps(value)
    p.write_bytes(value.encode() if isinstance(value, str) else value)


def sha(data): return hashlib.sha256(data).hexdigest()


@unittest.skipUnless(os.name == 'nt', 'Windows Cargo/Tauri + PowerShell fixture')
class Preview(unittest.TestCase):
    def setUp(self):
        base = Path(tempfile.gettempdir()).resolve()
        self.tmp = tempfile.TemporaryDirectory(dir=base, prefix='dsh-turn-package-fixture-')
        self.root = Path(self.tmp.name).resolve()
        self.assertEqual(self.root.parent, base); self.assertTrue(self.root.name.startswith('dsh-turn-package-fixture-'))
        self.addCleanup(self.tmp.cleanup)
        r = self.root; self.h = r/'src-tauri/harness-host'; self.target = r/'src-tauri/target'
        self.hr = self.target/'fixture/chat-harness'; self.rt = self.hr/'runtime'; self.cache = r/'npm-cache'
        self.profile = self.target/'debug'; self.exe = self.profile/(APP+'.exe'); self.cargo = self.profile/'deps/inspiration_drawer.exe'
        self.output = r/'outputs'; self.output.mkdir(); write(self.output/'previous.zip', b'old ZIP is not writable input')
        self.make(SCRIPT, (ROOT/SCRIPT).read_bytes()); self.make('node_modules/acorn/dist/acorn.mjs', (ROOT/'node_modules/acorn/dist/acorn.mjs').read_bytes())
        for n in ['src-tauri/Cargo.toml','src-tauri/Cargo.lock','src-tauri/build.rs','package-lock.json','vite.config.ts','index.html','note.html',
                  'src/new-turn.ts','src-tauri/src/new-turn.rs','dist/index.html']: self.make(n, 'fixture')
        self.make('src-tauri/src/desktop_chat_harness.rs','const RUNTIME: &str = "h";\n')
        for n in ['package.json','src-tauri/tauri.conf.json']: self.make(n, {'version':'9.0.7'})
        for v in ['8','9']:
            for n in ['InspirationDrawer.Rhino.Headless.'+ext for ext in ['exe','dll','deps.json','runtimeconfig.json']]+['Rhino.Inside.dll']:
                self.make('src-tauri/resources/rhino-headless/'+v+'/'+n, n)
        self.make('src-tauri/resources/rhino-headless/Rhino.Inside.LICENSE.txt','license')
        for n in ['background/activeDrag.js','background/serviceWorker.js','bridge/desktopBridge.js','content/dragDetector.js','content/imageResolver.js']:
            for d in ['src','build']: self.make('browser-extension/'+d+'/'+n, n)
        self.make('browser-extension/build/manifest.json',{'manifest_version':3,'background':{'service_worker':'background/serviceWorker.js'},'content_scripts':[{'js':['content/imageResolver.js']}]})
        for n,ref in [('LICENSE.xterm','node_modules/@xterm/xterm/LICENSE'),('LICENSE.xterm-addon-fit','node_modules/@xterm/addon-fit/LICENSE')]+[(n,'src-tauri/resources/chat-harness/'+n) for n in ['LICENSE.DeepSeek','LICENSE.Node.js','DeepSeek-THIRD_PARTY_NOTICES.md','LICENSE.dsh-images','LICENSE.dsh-ui-design']]:
            self.make(ref, 'license'); write(self.hr/n, 'license')
        # Preserve the real net48 dependency layout, including localized DLLs and its manifest.
        actual_cua = json.loads((ROOT/'src-tauri/target/harness-cua/cua-helper.json').read_bytes())
        self.cua_files = {n:sha(('fixture '+n).encode()) for n in actual_cua['files']}
        self.cua_manifest = {'schemaVersion':1,'platform':'windows','architecture':'x64','framework':'net48',
                             'version':VERSION,'commit':CUA_COMMIT,'sdk':CUA_SDK,'patchSha256':CUA_PATCH,
                             'executable':'dsh-cua-windows.exe','signing':'unsigned','files':self.cua_files,
                             'sha256':self.cua_files['dsh-cua-windows.exe'],
                             'buildKey':sha(f'{CUA_COMMIT}\n{CUA_SDK}\nwin-x64\n{CUA_PATCH}'.encode())}
        for base in [self.rt/'cua',self.target/'harness-cua']:
            for n in self.cua_files: write(base/n,'fixture '+n)
            write(base/'cua-helper.json',self.cua_manifest)
        # A small, non-executable closed payload retains the real reviewed release lock,
        # Python identity and every locked library's metadata. No Python payload is run.
        self.primary_reference=self.target/'harness-primary-v3/primary-runtime'
        self.primary_staged=self.rt/'primary-runtime'
        upstream_lock=(ROOT/'scripts/primary-runtime/lock.json').read_bytes()
        lock=json.loads(upstream_lock)
        runtime=json.loads((ROOT/'src-tauri/target/harness-primary-v3/primary-runtime/runtime.json').read_bytes())
        payload={'runtime.json':json.dumps(runtime).encode(),'upstream-lock.json':upstream_lock,'LICENSE.DeepSeek':b'MIT fixture',
                 **{'dependencies/python/'+n:('fixture '+n).encode() for n in
                    ['python.exe','python3.dll','python312.dll','LICENSE.txt','Lib/venv/__init__.py','Lib/ensurepip/__init__.py']},
                 **{'dependencies/python/Lib/site-packages/'+n+'/__init__.py':b'# fixture' for n in
                    ['numpy','pandas','docx','pptx','openpyxl','PIL','lxml','xlsxwriter','pypdf']},
                 'dependencies/python/Lib/__pycache__/uuid.cpython-312.pyc':b'official precompiled fixture',
                 'dependencies/python/Lib/site-packages/pip/_vendor/certifi/cacert.pem':b'PUBLIC CA FIXTURE',
                 'dependencies/python/Lib/site-packages/docx/templates/default-docx-template/_rels/.rels':b'<Relationships/>',
                 'dependencies/python/Scripts/.empty':b''}
        for wheel in [*lock['targets']['win-x64']['wheels'],*lock['wheels']]:
            name,version=wheel['url'].rsplit('/',1)[1].split('-')[:2]
            payload[f'dependencies/python/Lib/site-packages/{name}-{version}.dist-info/METADATA']=f'Name: {name}\nVersion: {version}\n'.encode()
        self.primary_manifest={'version':1,'upstreamSha':CUA_COMMIT,'files':[
            {'path':name,'bytes':len(data),'sha256':sha(data)} for name,data in sorted(payload.items())]}
        for base in [self.primary_reference,self.primary_staged]:
            for n,data in payload.items(): write(base/n,data)
            write(base/'authoring-runtime.json',self.primary_manifest)
        self.make_extra_runtimes()
        for n in ('client.js','package.json','cad-worker.js','rhino-mesh.js','LICENSE.rhino3dm.txt'):
            for root in (self.h, self.rt): write(root/'plugin-panel-client'/n, 'fixture')
        # A nested import, a re-export, a package subpath and JSON are all required. None of this code may run.
        modules={'worker.mjs':"import './session-commands.mjs';",'turn-worker.mjs':"throw Error('DO NOT EXECUTE'); await import('./turn/adapter.mjs');",
                 'turn/adapter.mjs':"export * from './part.mjs'; import ui from './routes.json' with {type:'json'};",'turn/routes.json':'{}',
                 'turn/part.mjs':"import '@deepseek-ai/dsh-new-module/native';",'local-tools.mjs':"import './windows-native-runtime.mjs';",
                 'runtime-recovery.mjs':"import './features/recovery.mjs';",'features/recovery.mjs':'export {};',
                 'verify-artifact.mjs':'export {};',
                 'capabilities.mjs':'export {};','features-host.mjs':"import './features/jobs.mjs';",'features/jobs.mjs':'export {};' }
        for n,v in modules.items(): write(self.h/n,v); write(self.rt/n,v)
        vendor={'@deepseek-ai/'+n for n in ['dsh-agent-loop','dsh-api-session-controller','dsh-cua-windows','dsh-new-module']}
        for n in ['session-commands.mjs','windows-native-runtime.mjs','panel-test-react.js']:
            generated = Path(os.environ.get('DSH_TURN_QA_GENERATED_ROOT',ROOT/'src-tauri/target/runtime-v2-native-authoring-validation/chat-harness/runtime'))
            raw=(generated/n).read_bytes(); write(self.rt/n,raw)
            for spec in re.findall(rb'from "([^"\r\n]+)"',raw):
                s=spec.decode(); name='/'.join(s.split('/')[:2]) if s.startswith('@') else s.split('/')[0]
                if not s.startswith('node:'): vendor.add(name)
        deps={n:(VERSION if n.startswith('@deepseek-ai/') else '1.0.0') for n in vendor}; opt={'node-win-x64':'24.22.3'}
        host={'name':'fixture-host','dependencies':deps,'optionalDependencies':opt}; self.lock={'lockfileVersion':3,'packages':{'':host}}
        self.blobs={}; write(self.h/'package.json',host); write(self.rt/'package.json',host)
        for n,v in sorted((deps|opt).items()):
            pkg={'name':n,'version':v,'type':'module','exports':{k:'./entry.js' for k in ['.','./fork','./native','./native-client']}}
            members={'package.json':json.dumps(pkg).encode(),'entry.js':b'throw Error("do not execute vendor");','license.txt':b'license'}
            if n=='node-win-x64': members['bin/node.exe']=b'DO NOT EXECUTE staged node'
            stream=io.BytesIO()
            with tarfile.open(fileobj=stream,mode='w:gz') as t:
                for rel,b in members.items():
                    item=tarfile.TarInfo('package/'+rel); item.size=len(b); t.addfile(item,io.BytesIO(b))
                    if n!='node-win-x64': write(self.rt/'node_modules'/n/rel,b)
                    elif rel=='bin/node.exe': write(self.rt/'node.exe',b)
            data=stream.getvalue(); hh=hashlib.sha512(data); key=hh.hexdigest(); blob=self.cache/'_cacache/content-v2/sha512'/key[:2]/key[2:4]/key[4:]; write(blob,data); self.blobs[n]=blob
            self.lock['packages']['node_modules/'+n]={'version':v,'integrity':'sha512-'+base64.b64encode(hh.digest()).decode(),'resolved':'https://registry.npmjs.org/'+n+'/-/fixture.tgz'}
        self.lockfile=self.h/'package-lock.json'; write(self.lockfile,self.lock)
        self.config={'identifier':ID,'mainBinaryName':APP,'plugins':{'updater':{'endpoints':[]}},'bundle':{'createUpdaterArtifacts':False}}
        slot='inspiration-drawer-a1b2'; out=self.profile/'build'/slot/'out'; out.mkdir(parents=True)
        write(self.cargo.with_suffix('.d'),'# env-dep:OUT_DIR='+str(out).replace('\\','\\\\')+'\n')
        self.fp=self.profile/'.fingerprint'/slot/'run-build-script-build-script-build.json'; self.fingerprint(self.config)
        pe=bytearray(1024); pe[:2]=b'MZ'; struct.pack_into('<I',pe,60,128); pe[128:134]=b'PE\0\0\x64\x86'; pe[152:154]=b'\x0b\x02'
        pe.extend((' '.join([APP, '9.0.7', ID, 'turn-worker.mjs','desktop_dsh_turn'])).encode()); write(self.exe,pe); write(self.cargo,pe)
        self.zip=self.output/'InspirationDrawer-DSH-Turn-Preview-9.0.7-fixture-win-x64'/'InspirationDrawer-DSH-Turn-Preview-9.0.7-fixture-win-x64.zip'

    def make(self,n,v): write(self.root/n,v)

    def make_extra_runtimes(self):
        self.extras={}
        cad_source=ROOT/'scripts/cad-runtime'; lock_raw=(cad_source/'lock.json').read_bytes(); lock=json.loads(lock_raw)
        payload={n:(cad_source/n).read_bytes() for n in ['cad_worker.py','cad_helpers.py','README.md','lock.json']}
        payload.update({'python/'+n:('fixture '+n).encode() for n in
            ['python.exe','python3.dll','python312.dll','LICENSE.txt','Lib/venv/__init__.py',
             'Lib/__pycache__/enum.cpython-312.pyc','Lib/site-packages/OCP/OCP.pyd']})
        for license in lock['licenses']:
            payload['licenses/'+license['path']]=(ROOT/'src-tauri/target/harness-cad-v4/cad-runtime/licenses'/license['path']).read_bytes()
        for wheel in lock['wheels']:
            name,version=wheel['url'].rsplit('/',1)[1].split('-')[:2]
            payload[f'python/Lib/site-packages/{name}-{version}.dist-info/METADATA']=f'Name: {name}\nVersion: {version}\n'.encode()
        actual=json.loads((ROOT/'src-tauri/target/harness-cad-v4/cad-runtime/cad-runtime.json').read_bytes())
        manifest={k:v for k,v in actual.items() if k!='files'}
        manifest['primaryManifestSha256']=sha((self.primary_reference/'authoring-runtime.json').read_bytes())
        self.add_extra('cad','harness-cad-v4/cad-runtime','cad-runtime.json',manifest,payload,'python/python.exe')
        media_source=ROOT/'scripts/media-runtime'; real=ROOT/'src-tauri/target/harness-media-v1/media-runtime'
        payload={n:(real/n).read_bytes() for n in ['runtime.json','package.json','package-lock.json','NOTICE.txt',
            'licenses/SenseVoice-MODEL_LICENSE.txt','licenses/Silero-LICENSE.txt']}
        payload.update({n:('fixture '+n).encode() for n in ['ffmpeg/bin/ffmpeg.exe','ffmpeg/bin/ffprobe.exe','ffmpeg/bin/avcodec-63.dll',
            'models/model.int8.onnx','models/tokens.txt','models/silero_vad.onnx',
            'node_modules/@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/lib/worker.js',
            'node_modules/sherpa-onnx-win-x64/sherpa-onnx.node','node_modules/sherpa-onnx-win-x64/onnxruntime.dll',
            'node_modules/.package-lock.json','node_modules/@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/lib/worker.js.map']})
        for name,version in json.loads(payload['package.json'])['dependencies'].items():
            payload['node_modules/'+name+'/package.json']=json.dumps({'name':name,'version':version}).encode()
        self.add_extra('media','harness-media-v1/media-runtime','media-runtime.json',{'version':1,'target':'win-x64'},payload,'models/model.int8.onnx')
        self.make('scripts/media-runtime/assets.json',(media_source/'assets.json').read_bytes())
        self.make('scripts/media-runtime/package-lock.json',(media_source/'package-lock.json').read_bytes())
        self.make('scripts/media-runtime/payload.sha256',self.extras['media']['pin']+'\n')
        for name in ['cad_worker.py','cad_helpers.py','README.md','lock.json']: self.make('scripts/cad-runtime/'+name,(cad_source/name).read_bytes())

    def add_extra(self,kind,reference,manifest_name,identity,payload,critical):
        manifest={**identity,'files':[{'path':name,'bytes':len(data),'sha256':sha(data)} for name,data in sorted(payload.items())]}
        raw=(json.dumps(manifest,indent=2)+'\n').encode(); pin=sha(raw)
        reference=self.target/reference; staged=self.rt/(kind+'-runtime')
        for base in [reference,staged]:
            for name,data in payload.items(): write(base/name,data)
            write(base/manifest_name,raw)
        production=(self.root/SCRIPT).read_text('utf-8')
        production,count=re.subn(r"(?m)^"+kind.upper()+r"_MANIFEST_SHA = '[0-9a-f]{64}'$",kind.upper()+"_MANIFEST_SHA = '"+pin+"'",production)
        self.assertEqual(count,1); write(self.root/SCRIPT,production)
        self.extras[kind]={'reference':reference,'staged':staged,'manifest':manifest_name,'raw':raw,'files':payload,'pin':pin,'critical':critical}

    def fingerprint(self, cfg): write(self.fp,{'local':[{'RerunIfEnvChanged':{'var':'TAURI_CONFIG','val':json.dumps(cfg)}}]})

    def run_ps(self,*args,fail=None):
        ps=shutil.which(os.getenv('DSH_TURN_QA_POWERSHELL','pwsh')) or shutil.which('powershell.exe'); cmd=[ps,'-NoProfile','-NonInteractive','-File',str(self.root/SCRIPT),*map(str,args)]
        p=subprocess.run(cmd,cwd=self.root,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=60)
        text=p.stdout.decode('utf-8',errors='replace'); self.assertEqual(p.returncode==0,fail is None,text)
        if fail: self.assertIn(fail,text)
        return text

    def pack(self,fail=None):
        args=['-BuildStartedUtc','2020-01-01T00:00:00Z','-HarnessRoot',self.hr,'-NpmCache',self.cache,'-Tag','fixture']
        self.run_ps(*args,fail=fail); self.assertEqual((self.output/'previous.zip').read_bytes(),b'old ZIP is not writable input')
        self.assertFalse(list(self.output.glob('.pending*')))

    def test_success_and_readback(self):
        for f in [self.profile/'inspiration-drawer-quality-preview.exe',self.hr/'.env.local',self.rt/'old-worker.mjs',self.rt/'cua/debug.log',
                  self.rt/'node_modules/@deepseek-ai/dsh-new-module/token.json',self.rt/'node_modules/unlocked-old/old.exe',self.root/'browser-extension/build/private.pem']:
            write(f,'credential canary')
        self.pack(); before=sha(self.zip.read_bytes()); self.run_ps('-VerifyZip',self.zip,'-ExpectedZipSha256',before)
        with zipfile.ZipFile(self.zip) as z:
            prefix=self.zip.stem+'/'; contents={i[len(prefix):]:z.read(i) for i in z.namelist()}
        lines=contents.pop('MANIFEST.sha256').decode().splitlines(); self.assertEqual(lines,[sha(data)+'  '+k for k,data in sorted(contents.items())]); self.assertFalse(any(b'credential canary' in b for b in contents.values()))
        for rel in ['turn-worker.mjs','turn/adapter.mjs','turn/part.mjs','turn/routes.json','session-commands.mjs','node_modules/@deepseek-ai/dsh-new-module/entry.js']:
            self.assertIn('h/'+rel,contents)
        for rel in ['runtime-recovery.mjs','verify-artifact.mjs','features/recovery.mjs',*('cua/'+n for n in [*self.cua_files,'cua-helper.json'])]:
            self.assertIn('h/'+rel,contents)
        primary='h/primary-runtime/'
        self.assertEqual({n[len(primary):] for n in contents if n.startswith(primary)},
                         {r['path'] for r in self.primary_manifest['files']}|{'authoring-runtime.json'})
        self.assertIn(primary+'dependencies/python/Lib/__pycache__/uuid.cpython-312.pyc',contents)
        self.assertIn(primary+'dependencies/python/Lib/site-packages/pip/_vendor/certifi/cacert.pem',contents)
        for kind,spec in self.extras.items():
            prefix='h/'+kind+'-runtime/'
            self.assertEqual({n[len(prefix):] for n in contents if n.startswith(prefix)},set(spec['files'])|{spec['manifest']})
        self.assertIn('h/cad-runtime/python/Lib/__pycache__/enum.cpython-312.pyc',contents)
        self.assertIn('h/media-runtime/node_modules/.package-lock.json',contents)
        self.assertIn('h/media-runtime/node_modules/@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/lib/worker.js.map',contents)
        self.assertEqual(contents[APP+'.exe'],self.cargo.read_bytes()); self.pack(fail='Refusing to overwrite'); self.assertEqual(sha(self.zip.read_bytes()),before)
        self.run_ps('-VerifyZip',self.zip,'-ExpectedZipSha256','0'*64,fail='ZIP SHA-256 mismatch')
        # Even if somebody recomputes the outer checksum, the stale internal manifest must fail.
        tamper=self.root/'tampered'/self.zip.name; tamper.parent.mkdir()
        with zipfile.ZipFile(self.zip) as a, zipfile.ZipFile(tamper,'x') as b:
            for i in a.namelist(): b.writestr(i, b'changed' if i.endswith('/turn/part.mjs') else a.read(i))
        write(Path(str(tamper)+'.sha256'),sha(tamper.read_bytes())+'  '+tamper.name+'\n'); self.run_ps('-VerifyZip',tamper,fail='Manifest SHA-256 mismatch')

    def test_runtime_layout_matches_native_and_rejects_rehashed_legacy_tree(self):
        native=(ROOT/'src-tauri/src/desktop_chat_harness.rs').read_text('utf-8')
        runtime=re.findall(r'(?m)^\s*const RUNTIME:\s*&str\s*=\s*"([^"\r\n]+)"\s*;',native)
        self.assertEqual(runtime,['h'])
        source=self.root/'src-tauri/src/desktop_chat_harness.rs'; original=source.read_bytes(); timestamps=source.stat()
        write(source,'const RUNTIME: &str = "chat-harness/runtime";\n')
        os.utime(source,ns=(timestamps.st_atime_ns,timestamps.st_mtime_ns))
        try: self.pack(fail='Native runtime resource layout disagrees')
        finally:
            write(source,original); os.utime(source,ns=(timestamps.st_atime_ns,timestamps.st_mtime_ns))
        self.assertFalse(self.zip.parent.exists())
        self.pack()
        prefix=self.zip.stem+'/'
        with zipfile.ZipFile(self.zip) as archive:
            original_members={name:archive.read(name) for name in archive.namelist()}
        contents={name[len(prefix):] for name in original_members}
        self.assertTrue({'h/worker.mjs','h/turn-worker.mjs','h/node.exe','h/primary-runtime/authoring-runtime.json',
                         'h/cad-runtime/cad_worker.py','h/media-runtime/ffmpeg/bin/ffmpeg.exe',
                         'chat-harness/LICENSE.DeepSeek','chat-harness/DeepSeek-THIRD_PARTY_NOTICES.md'}<=contents)
        self.assertFalse(any(name.startswith('chat-harness/runtime/') for name in contents))
        info=json.loads(original_members[prefix+'BUILD-INFO.json'])
        self.assertEqual(info['runtimeResourceDirectory'],runtime[0])
        for case in ['legacy-tree','legacy-build-info']:
            with self.subTest(case=case):
                members=dict(original_members)
                if case=='legacy-tree':
                    members={prefix+'chat-harness/runtime/'+name[len(prefix+'h/'):] if name.startswith(prefix+'h/') else name:data
                             for name,data in members.items()}
                else:
                    changed=dict(info,runtimeResourceDirectory='chat-harness/runtime')
                    members[prefix+'BUILD-INFO.json']=json.dumps(changed).encode()
                manifest=prefix+'MANIFEST.sha256'
                members[manifest]=''.join(sha(data)+'  '+name[len(prefix):]+'\n' for name,data in sorted(members.items()) if name!=manifest).encode()
                tamper=self.root/case/self.zip.name; tamper.parent.mkdir()
                with zipfile.ZipFile(tamper,'x') as archive:
                    for name,data in members.items(): archive.writestr(name,data)
                write(Path(str(tamper)+'.sha256'),sha(tamper.read_bytes())+'  '+tamper.name+'\n')
                self.run_ps('-VerifyZip',tamper,fail='primary-runtime manifest' if case=='legacy-tree' else 'Invalid runtime resource layout')

    def test_broken_inputs_never_publish(self):
        for path in [self.exe,self.rt/'turn-worker.mjs',self.rt/'runtime-recovery.mjs',self.rt/'verify-artifact.mjs',self.rt/'turn/part.mjs',self.rt/'session-commands.mjs',self.rt/'cua/dsh-cua-windows.exe',
                     self.rt/'cua/CuaProtocol.dll',self.rt/'cua/System.Text.Json.dll',self.rt/'cua/zh-Hans/System.CommandLine.resources.dll',self.rt/'cua/cua-helper.json',
                     self.rt/'node_modules/@deepseek-ai/dsh-agent-loop/license.txt',self.blobs['node-win-x64']]:
            with self.subTest(missing=path.name):
                saved=path.with_suffix('.fixture-hold'); path.rename(saved)
                try: self.pack(fail='refused')
                finally: saved.rename(path)
                self.assertFalse(self.zip.parent.exists())
        for path,hint in [(self.cargo,'current Cargo-linked'),(self.rt/'turn/adapter.mjs','Stale/changed'),(self.rt/'node.exe','Stale/changed'),
                          (self.rt/'node_modules/@deepseek-ai/dsh-agent-loop/entry.js','Stale/changed'),(self.blobs['node-win-x64'],'Corrupt cached tarball'),
                          (self.rt/'session-commands.mjs','wrong-version generated')]:
            with self.subTest(changed=path.name):
                b=path.read_bytes(); write(path,b+b' ')
                try: self.pack(fail=hint)
                finally: write(path,b)
                self.assertFalse(self.zip.parent.exists())

    def test_compiled_personal_provider_command_is_refused(self):
        image = self.exe.read_bytes() + b'get_byok_unlock_status'
        write(self.cargo, image)
        write(self.exe, image)
        self.pack(fail='retired personal-provider command')
        self.assertFalse(self.zip.parent.exists())

    def test_frontend_source_newer_than_bundle_is_refused(self):
        original = (self.root/'dist/index.html').stat().st_mtime
        os.utime(self.root/'dist/index.html', (original - 60, original - 60))
        self.pack(fail='Frontend build predates source')
        self.assertFalse(self.zip.parent.exists())

    def test_linked_module_is_refused(self):
        external=self.root/'not-input/private.mjs'; write(external,b'not an input'); entry=self.rt/'turn/part.mjs'
        entry.unlink(); os.link(external,entry)
        self.pack(fail='Missing/linked/outside runtime'); self.assertFalse(self.zip.parent.exists())
        self.assertEqual(external.read_bytes(),b'not an input')

    def test_cua_manifest_identity_completeness_and_links(self):
        for field,value,hint in [('version','0.2.3-alpha.2','CUA payload identity'),('commit','0'*40,'CUA payload identity'),
                                 ('patchSha256','0'*64,'CUA payload identity'),('buildKey','0'*64,'CUA build key mismatch')]:
            with self.subTest(field=field):
                changed=dict(self.cua_manifest,**{field:value})
                write(self.target/'harness-cua/cua-helper.json',changed)
                self.pack(fail=hint); self.assertFalse(self.zip.parent.exists())
        write(self.target/'harness-cua/cua-helper.json',self.cua_manifest)
        omitted=dict(self.cua_manifest,files={n:h for n,h in self.cua_files.items() if not n.startswith('zh-Hans/')})
        write(self.target/'harness-cua/cua-helper.json',omitted)
        self.pack(fail='Unreviewed CUA payload layout'); self.assertFalse(self.zip.parent.exists())
        write(self.target/'harness-cua/cua-helper.json',self.cua_manifest)
        staged=self.rt/'cua/System.Text.Json.dll'; raw=staged.read_bytes()
        write(staged,raw+b'tamper'); self.pack(fail='Stale/changed'); write(staged,raw)
        reference=self.target/'harness-cua/System.Text.Json.dll'; write(reference,raw+b'tamper')
        self.pack(fail='CUA reference hash mismatch'); write(reference,raw)
        # An omitted transitive dependency must fail even if the attacker rewrites the outer ZIP checksum.
        self.pack(); tamper=self.root/'missing-cua'/self.zip.name; tamper.parent.mkdir()
        with zipfile.ZipFile(self.zip) as source:
            prefix=self.zip.stem+'/'; members={n:source.read(n) for n in source.namelist()}
        del members[prefix+'h/cua/zh-Hans/System.CommandLine.resources.dll']
        manifest=prefix+'MANIFEST.sha256'
        members[manifest]=''.join(sha(data)+'  '+name[len(prefix):]+'\n' for name,data in sorted(members.items()) if name!=manifest).encode()
        with zipfile.ZipFile(tamper,'x') as output:
            for name,data in members.items(): output.writestr(name,data)
        write(Path(str(tamper)+'.sha256'),sha(tamper.read_bytes())+'  '+tamper.name+'\n')
        self.run_ps('-VerifyZip',tamper,fail='CUA archive file set')

    def test_cua_hardlinked_dependency_is_refused(self):
        external=self.root/'not-input/private.dll'; write(external,b'private DLL')
        staged=self.rt/'cua/CuaProtocol.dll'; staged.unlink(); os.link(external,staged)
        self.pack(fail='Not an ordinary input file'); self.assertFalse(self.zip.parent.exists())
        self.assertEqual(external.read_bytes(),b'private DLL')

    def test_primary_missing_tampered_extra_and_hardlinked_inputs_never_publish(self):
        for base in [self.primary_reference,self.primary_staged]:
            path=base/'dependencies/python/python.exe'; raw=path.read_bytes()
            with self.subTest(root=base,case='missing'):
                path.unlink()
                try: self.pack(fail='Primary-runtime file set')
                finally: write(path,raw)
            with self.subTest(root=base,case='tamper'):
                write(path,raw+b'changed')
                try: self.pack(fail='Primary-runtime size/SHA-256 mismatch')
                finally: write(path,raw)
            with self.subTest(root=base,case='extra'):
                extra=base/'dependencies/python/Lib/unreviewed.py'; write(extra,'extra')
                try: self.pack(fail='Extra primary-runtime input file')
                finally: extra.unlink()
            with self.subTest(root=base,case='hardlink'):
                external=self.root/'not-input/python.exe'; write(external,raw); path.unlink(); os.link(external,path)
                try: self.pack(fail='Not an ordinary input file')
                finally: path.unlink(); write(path,raw); external.unlink()
            self.assertFalse(self.zip.parent.exists())

    def test_primary_locked_identity_and_manifest_only_exceptions(self):
        original=json.loads(json.dumps(self.primary_manifest))
        for changed,hint in [
            (dict(original,version=2),'primary-runtime identity'),
            (dict(original,upstreamSha='0'*40),'primary-runtime identity'),
            (dict(original,files=original['files']+[dict(original['files'][0],path='authoring-runtime.json')]),'Invalid primary-runtime member'),
            (dict(original,files=original['files']+[dict(original['files'][0],path='dependencies/python/Lib/__pycache__/secrets.json')]),'Excluded primary-runtime'),
            (dict(original,files=original['files']+[dict(original['files'][0],path='dependencies/python/private.pem')]),'Excluded primary-runtime'),
            (dict(original,files=original['files']+[dict(original['files'][0],path='../escape.py')]),'Unsafe relative name'),
            (dict(original,files=original['files']+[dict(original['files'][0],path=original['files'][0]['path'].upper())]),'Invalid primary-runtime member'),
        ]:
            with self.subTest(hint=hint):
                write(self.primary_reference/'authoring-runtime.json',changed)
                try: self.pack(fail=hint)
                finally: write(self.primary_reference/'authoring-runtime.json',original)
        for member,update,hint in [
            ('upstream-lock.json',lambda data:data+b' ','Unreviewed primary-runtime upstream lock'),
            ('runtime.json',lambda data:json.dumps(dict(json.loads(data),python='3.11.0')).encode(),'metadata does not match'),
            ('runtime.json',lambda data:json.dumps({k:v for k,v in json.loads(data).items() if k!='desktopVersion'}).encode(),'metadata does not match'),
            ('runtime.json',lambda data:json.dumps(dict(json.loads(data),desktopVersion='')).encode(),'metadata does not match'),
            ('dependencies/python/Lib/site-packages/python_docx-1.2.0.dist-info/METADATA',lambda data:data.replace(b'1.2.0',b'9.9.9'),'Wrong primary-runtime library identity'),
        ]:
            with self.subTest(member=member):
                raw=(self.primary_reference/member).read_bytes(); changed=update(raw)
                manifest=json.loads(json.dumps(original))
                for row in manifest['files']:
                    if row['path']==member: row.update(bytes=len(changed),sha256=sha(changed))
                for base in [self.primary_reference,self.primary_staged]:
                    write(base/member,changed); write(base/'authoring-runtime.json',manifest)
                try: self.pack(fail=hint)
                finally:
                    for base in [self.primary_reference,self.primary_staged]:
                        write(base/member,raw); write(base/'authoring-runtime.json',original)
        self.assertFalse(self.zip.parent.exists())

    def test_primary_reparse_directory_is_refused_without_reading_external_files(self):
        external=self.root/'not-input/external'; write(external/'keep.txt','private marker')
        link=self.primary_staged/'dependencies/python/Lib/redirected'
        result=subprocess.run(['cmd.exe','/d','/c','mklink','/J',str(link),str(external)],capture_output=True)
        self.assertEqual(result.returncode,0,result.stdout+result.stderr)
        try: self.pack(fail='Not a plain directory')
        finally: link.rmdir()
        self.assertEqual((external/'keep.txt').read_text(),'private marker')
        self.assertFalse(self.zip.parent.exists())

    def test_nonregular_archive_primary_entries_are_refused(self):
        self.pack()
        for case,system,attributes in [('fifo',3,(stat.S_IFIFO|0o600)<<16),('reparse',0,stat.FILE_ATTRIBUTE_REPARSE_POINT)]:
            with self.subTest(case=case):
                tamper=self.root/case/self.zip.name; tamper.parent.mkdir()
                target=self.zip.stem+'/h/primary-runtime/dependencies/python/python.exe'
                with zipfile.ZipFile(self.zip) as source,zipfile.ZipFile(tamper,'x') as output:
                    for info in source.infolist():
                        data=source.read(info)
                        if info.filename==target: info.create_system=system; info.external_attr=attributes
                        output.writestr(info,data)
                write(Path(str(tamper)+'.sha256'),sha(tamper.read_bytes())+'  '+tamper.name+'\n')
                self.run_ps('-VerifyZip',tamper,fail='Unexpected ZIP layout')

    def test_primary_archive_closure_remains_required_after_outer_rehash(self):
        self.pack()
        for case in ['missing','tamper','extra','missing-manifest']:
            with self.subTest(case=case):
                tamper=self.root/case/self.zip.name; tamper.parent.mkdir()
                with zipfile.ZipFile(self.zip) as source:
                    prefix=self.zip.stem+'/'; members={n:source.read(n) for n in source.namelist()}
                base=prefix+'h/primary-runtime/'
                target=base+'dependencies/python/python.exe'
                if case=='missing': del members[target]
                elif case=='tamper': members[target]+=b'changed'
                elif case=='extra': members[base+'dependencies/python/extra.py']=b'extra'
                else: del members[base+'authoring-runtime.json']
                manifest=prefix+'MANIFEST.sha256'
                members[manifest]=''.join(sha(data)+'  '+name[len(prefix):]+'\n' for name,data in sorted(members.items()) if name!=manifest).encode()
                with zipfile.ZipFile(tamper,'x') as output:
                    for name,data in members.items(): output.writestr(name,data)
                write(Path(str(tamper)+'.sha256'),sha(tamper.read_bytes())+'  '+tamper.name+'\n')
                self.run_ps('-VerifyZip',tamper,fail='primary-runtime manifest' if case=='missing-manifest' else 'Primary-runtime')

    def test_build_identity_version_and_no_workspace_fallback(self):
        for cfg,hint in [(dict(self.config,identifier=ID+'-old'),'Compiled identifier'),(dict(self.config,plugins={'updater':{'endpoints':['offline-invalid']}}),'updater endpoints')]:
            self.fingerprint(cfg); self.pack(fail=hint); self.assertFalse(self.zip.parent.exists())
        self.fingerprint(self.config); old=self.exe.stat(); os.utime(self.exe,(1_500_000_000,1_500_000_000)); self.pack(fail='predates final build'); os.utime(self.exe,ns=(old.st_atime_ns,old.st_mtime_ns))
        self.lock['packages']['node_modules/@deepseek-ai/dsh-cua-windows']['version']='0.0.1'; write(self.lockfile,self.lock); self.pack(fail='Unpinned host dependency')
        write(self.root/'node_modules/only-in-workspace/package.json',{'name':'only-in-workspace','main':'index.js'}); write(self.root/'node_modules/only-in-workspace/index.js','export {};')
        for base in [self.rt,self.h]: write(base/'turn/part.mjs',"import 'only-in-workspace';")
        self.pack(fail='only-in-workspace'); self.assertFalse(self.zip.parent.exists())

    def test_cad_and_media_missing_tampered_extra_or_linked_inputs_never_publish(self):
        for kind,spec in self.extras.items():
            for base in [spec['reference'],spec['staged']]:
                path=base/spec['critical']; raw=path.read_bytes()
                with self.subTest(kind=kind,base=base,case='missing'):
                    path.unlink()
                    try: self.pack(fail=kind+'-runtime file set')
                    finally: write(path,raw)
                with self.subTest(kind=kind,base=base,case='tamper'):
                    write(path,raw+b'changed')
                    try: self.pack(fail=kind+'-runtime size/SHA-256 mismatch')
                    finally: write(path,raw)
                with self.subTest(kind=kind,base=base,case='extra'):
                    extra=base/'unknown/private.key'; write(extra,'credential canary')
                    try: self.pack(fail='Extra '+kind+'-runtime input file')
                    finally: extra.unlink(); extra.parent.rmdir()
                with self.subTest(kind=kind,base=base,case='hardlink'):
                    external=self.root/'not-input'/kind; write(external,raw); path.unlink(); os.link(external,path)
                    try: self.pack(fail='Not an ordinary input file')
                    finally: path.unlink(); write(path,raw); external.unlink()
                self.assertFalse(self.zip.parent.exists())

    def test_cad_and_media_reviewed_manifest_and_source_identity_are_mandatory(self):
        for kind,spec in self.extras.items():
            for base in [spec['reference'],spec['staged']]:
                manifest=base/spec['manifest']
                with self.subTest(kind=kind,case='missing-manifest'):
                    manifest.unlink()
                    try: self.pack(fail='refused')
                    finally: write(manifest,spec['raw'])
                with self.subTest(kind=kind,case='rewritten-manifest'):
                    changed=json.loads(spec['raw']); changed['files']=[row for row in changed['files'] if row['path']!=spec['critical']]
                    write(manifest,changed)
                    try: self.pack(fail='Unreviewed '+kind+'-runtime manifest SHA-256')
                    finally: write(manifest,spec['raw'])
        for path,hint in [(self.root/'scripts/cad-runtime/cad_worker.py','CAD-runtime scripts or lock are stale'),
                          (self.root/'scripts/media-runtime/assets.json','Media-runtime source lock changed'),
                          (self.root/'scripts/media-runtime/payload.sha256','Media-runtime source manifest pin changed')]:
            with self.subTest(source=path):
                raw=path.read_bytes(); write(path,raw+b'changed')
                try: self.pack(fail=hint)
                finally: write(path,raw)
        self.assertFalse(self.zip.parent.exists())

    def test_cad_and_media_reparse_directories_never_follow_external_files(self):
        external=self.root/'not-input/external'; write(external/'keep.txt','private marker')
        for kind,spec in self.extras.items():
            link=spec['staged']/'linked'
            result=subprocess.run(['cmd.exe','/d','/c','mklink','/J',str(link),str(external)],capture_output=True)
            self.assertEqual(result.returncode,0,result.stdout+result.stderr)
            try: self.pack(fail='Not a plain directory')
            finally: link.rmdir()
        self.assertEqual((external/'keep.txt').read_text(),'private marker')

    def test_cad_and_media_archives_reject_rehashed_missing_tampered_extra_or_rewritten_members(self):
        self.pack()
        for kind,spec in self.extras.items():
            for case in ['missing','tamper','extra','missing-manifest','rewrite-inner-manifest']:
                with self.subTest(kind=kind,case=case):
                    tamper=self.root/(kind+'-'+case)/self.zip.name; tamper.parent.mkdir()
                    with zipfile.ZipFile(self.zip) as source:
                        prefix=self.zip.stem+'/'; members={n:source.read(n) for n in source.namelist()}
                    base=prefix+'h/'+kind+'-runtime/'
                    target=base+spec['critical']
                    if case in ['missing','rewrite-inner-manifest']: del members[target]
                    elif case=='tamper': members[target]+=b'changed'
                    elif case=='extra': members[base+'private.key']=b'extra'
                    else: del members[base+spec['manifest']]
                    if case=='rewrite-inner-manifest':
                        doc=json.loads(members[base+spec['manifest']]); doc['files']=[row for row in doc['files'] if row['path']!=spec['critical']]
                        members[base+spec['manifest']]=json.dumps(doc).encode()
                    manifest=prefix+'MANIFEST.sha256'
                    members[manifest]=''.join(sha(data)+'  '+name[len(prefix):]+'\n' for name,data in sorted(members.items()) if name!=manifest).encode()
                    with zipfile.ZipFile(tamper,'x') as output:
                        for name,data in members.items(): output.writestr(name,data)
                    write(Path(str(tamper)+'.sha256'),sha(tamper.read_bytes())+'  '+tamper.name+'\n')
                    self.run_ps('-VerifyZip',tamper,fail=kind+'-runtime')


if __name__ == '__main__': unittest.main()
