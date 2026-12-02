"""Offline Windows fixture. Run: python -I -B scripts/tests/package-dsh-turn-preview.test.py -v
No compile, npm install, app, worker, network, signing or real output. Uses the local JS parser and the
TWO small, previously generated official JS bundles (their reviewed pins are not relaxed for tests).
"""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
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
VERSION = '0.2.3-alpha.2'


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
        for n in ['package.json','src-tauri/tauri.conf.json']: self.make(n, {'version':'9.0.7'})
        self.make('cloudflared.exe', 'cloud fixture')
        for v in ['8','9']:
            for n in ['InspirationDrawer.Rhino.Headless.'+ext for ext in ['exe','dll','deps.json','runtimeconfig.json']]+['Rhino.Inside.dll']:
                self.make('src-tauri/resources/rhino-headless/'+v+'/'+n, n)
        self.make('src-tauri/resources/rhino-headless/Rhino.Inside.LICENSE.txt','license')
        for n in ['background/activeDrag.js','background/serviceWorker.js','bridge/desktopBridge.js','content/dragDetector.js','content/imageResolver.js']:
            for d in ['src','build']: self.make('browser-extension/'+d+'/'+n, n)
        self.make('browser-extension/build/manifest.json',{'manifest_version':3,'background':{'service_worker':'background/serviceWorker.js'},'content_scripts':[{'js':['content/imageResolver.js']}]})
        for n,ref in [('LICENSE.xterm','node_modules/@xterm/xterm/LICENSE'),('LICENSE.xterm-addon-fit','node_modules/@xterm/addon-fit/LICENSE')]+[(n,'src-tauri/resources/chat-harness/'+n) for n in ['LICENSE.DeepSeek','LICENSE.Node.js','DeepSeek-THIRD_PARTY_NOTICES.md']]:
            self.make(ref, 'license'); write(self.hr/n, 'license')
        for n in ['dsh-cua-windows.exe','LICENSE.txt','ThirdPartyNotices.txt']:
            write(self.rt/'cua'/n,n); write(self.target/'harness-cua'/n,n)
        for n in ('client.js','package.json','cad-worker.js','rhino-mesh.js','LICENSE.rhino3dm.txt'):
            for root in (self.h, self.rt): write(root/'plugin-panel-client'/n, 'fixture')
        # A nested import, a re-export, a package subpath and JSON are all required. None of this code may run.
        modules={'worker.mjs':"import './session-commands.mjs';",'turn-worker.mjs':"throw Error('DO NOT EXECUTE'); await import('./turn/adapter.mjs');",
                 'turn/adapter.mjs':"export * from './part.mjs'; import ui from './routes.json' with {type:'json'};",'turn/routes.json':'{}',
                 'turn/part.mjs':"import '@deepseek-ai/dsh-new-module/native';",'local-tools.mjs':"import './windows-native-runtime.mjs';",
                 'capabilities.mjs':'export {};','features-host.mjs':"import './features/jobs.mjs';",'features/jobs.mjs':'export {};' }
        for n,v in modules.items(): write(self.h/n,v); write(self.rt/n,v)
        vendor={'@deepseek-ai/'+n for n in ['dsh-agent-loop','dsh-api-session-controller','dsh-cua-windows','dsh-new-module']}
        for n in ['session-commands.mjs','windows-native-runtime.mjs','panel-test-react.js']:
            raw=(ROOT/'src-tauri/resources/chat-harness/runtime'/n).read_bytes(); write(self.rt/n,raw)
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
            self.assertIn('chat-harness/runtime/'+rel,contents)
        self.assertEqual(contents[APP+'.exe'],self.cargo.read_bytes()); self.pack(fail='Refusing to overwrite'); self.assertEqual(sha(self.zip.read_bytes()),before)
        self.run_ps('-VerifyZip',self.zip,'-ExpectedZipSha256','0'*64,fail='ZIP SHA-256 mismatch')
        # Even if somebody recomputes the outer checksum, the stale internal manifest must fail.
        tamper=self.root/'tampered'/self.zip.name; tamper.parent.mkdir()
        with zipfile.ZipFile(self.zip) as a, zipfile.ZipFile(tamper,'x') as b:
            for i in a.namelist(): b.writestr(i, b'changed' if i.endswith('/turn/part.mjs') else a.read(i))
        write(Path(str(tamper)+'.sha256'),sha(tamper.read_bytes())+'  '+tamper.name+'\n'); self.run_ps('-VerifyZip',tamper,fail='Manifest SHA-256 mismatch')

    def test_broken_inputs_never_publish(self):
        for path in [self.exe,self.rt/'turn-worker.mjs',self.rt/'turn/part.mjs',self.rt/'session-commands.mjs',self.rt/'cua/dsh-cua-windows.exe',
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

    def test_build_identity_version_and_no_workspace_fallback(self):
        for cfg,hint in [(dict(self.config,identifier=ID+'-old'),'Compiled identifier'),(dict(self.config,plugins={'updater':{'endpoints':['offline-invalid']}}),'updater endpoints')]:
            self.fingerprint(cfg); self.pack(fail=hint); self.assertFalse(self.zip.parent.exists())
        self.fingerprint(self.config); old=self.exe.stat(); os.utime(self.exe,(1_500_000_000,1_500_000_000)); self.pack(fail='predates final build'); os.utime(self.exe,ns=(old.st_atime_ns,old.st_mtime_ns))
        self.lock['packages']['node_modules/@deepseek-ai/dsh-cua-windows']['version']='0.0.1'; write(self.lockfile,self.lock); self.pack(fail='Unpinned host dependency')
        write(self.root/'node_modules/only-in-workspace/package.json',{'name':'only-in-workspace','main':'index.js'}); write(self.root/'node_modules/only-in-workspace/index.js','export {};')
        for base in [self.rt,self.h]: write(base/'turn/part.mjs',"import 'only-in-workspace';")
        self.pack(fail='only-in-workspace'); self.assertFalse(self.zip.parent.exists())


if __name__ == '__main__': unittest.main()
