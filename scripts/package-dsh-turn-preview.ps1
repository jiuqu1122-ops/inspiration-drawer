#requires -Version 5.1
<#
.SYNOPSIS
  Seal an already compiled, offline Windows x64 DSH Turn company preview. Never builds or runs the app.
.DESCRIPTION
  Capture $start = [DateTimeOffset]::UtcNow.ToString('o') BEFORE the final compile. Build with
  identifier com.inspirationdrawer.harness-workspace and mainBinaryName inspiration-drawer-dsh-turn-preview.
  Supply the actual Cargo profile EXE, not a copy in outputs. HarnessRoot is the chat-harness directory
  produced by build-chat-harness.mjs --preview-root in a NEW directory under src-tauri/target.
  Paths are relative to the repository unless absolute. Requires Python 3.11+, development Node 24+,
  the project's installed JS parser and only the lock-addressed tarballs in the local npm cache.
  No npm, downloads, user profile/config discovery, Tauri, worker, installer or wallet is invoked.
  The output directory is published once, with the checked ZIP and its checksum together. No -Force.
.EXAMPLE
  .\scripts\package-dsh-turn-preview.ps1 -BuildStartedUtc $start -HarnessRoot src-tauri/target/turn-final/chat-harness
.EXAMPLE
  .\scripts\package-dsh-turn-preview.ps1 -VerifyZip $zip -ExpectedZipSha256 $digestFromBuilder
#>
[CmdletBinding(DefaultParameterSetName='Package')]
param(
    [Parameter(ParameterSetName='Package', Mandatory)][DateTimeOffset]$BuildStartedUtc,
    [Parameter(ParameterSetName='Package')][string]$ExePath = 'src-tauri/target/debug/inspiration-drawer-dsh-turn-preview.exe',
    [Parameter(ParameterSetName='Package')][string]$HarnessRoot = 'src-tauri/target/dsh-turn-preview/chat-harness',
    [Parameter(ParameterSetName='Package')][string]$NpmCache = $(if ($env:npm_config_cache) { $env:npm_config_cache } else { Join-Path $env:LOCALAPPDATA 'npm-cache' }),
    [Parameter(ParameterSetName='Package')][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9-]{0,47}$')][string]$Tag = $([DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)),
    [Parameter(ParameterSetName='Verify', Mandatory)][string]$VerifyZip,
    [Parameter(ParameterSetName='Verify')][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ExpectedZipSha256
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if ($env:OS -ne 'Windows_NT') { throw 'Windows x64 packaging host required.' }
$python = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
if ($PSCmdlet.ParameterSetName -eq 'Package') {
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $argv = @('pack', $root, $ExePath, $HarnessRoot, $NpmCache, $Tag, $BuildStartedUtc.ToUnixTimeMilliseconds(), $node)
} else {
    $argv = @('verify', $root, $VerifyZip)
    if ($ExpectedZipSha256) { $argv += $ExpectedZipSha256 }
}
# Standard-library tar/ZIP64 streaming (including hidden entries); do not use Compress-Archive or copy trees.
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$program = @'
import base64, datetime, hashlib, io, json, mmap, os, re, stat, struct, subprocess, sys, tarfile, tempfile, time, zipfile
from functools import lru_cache
from pathlib import Path, PureWindowsPath

APP = 'inspiration-drawer-dsh-turn-preview'
IDENT = 'com.inspirationdrawer.harness-workspace'  # The shipped company QA binary, NOT workbench-test or .app.
DSH = '0.2.3-alpha.2'
RT = 'chat-harness/runtime/'
MANIFEST = 'MANIFEST.sha256'
ENTRIES = ['worker.mjs', 'turn-worker.mjs', 'local-tools.mjs', 'capabilities.mjs', 'features-host.mjs']
# Both prior company and canonical outputs agree after removing ONLY esbuild's random install-directory prefix.
GENERATED = {'panel-test-react.js':'d1fdeb7d8c248664839d1b49db54298b309b08c8e5b1199ecc187542c1953cf7',
             'session-commands.mjs':'002a11be44b2e91b1a68b64d71e3b6e74e351d351865a984311f626046b82ba9',
             'windows-native-runtime.mjs':'5b3c2309ccb3450270f0eebaaffdac7e9d76d57a0a7924efe668d968bc56ee71'}
NOTICES = ['DeepSeek-THIRD_PARTY_NOTICES.md','LICENSE.DeepSeek','LICENSE.Node.js','LICENSE.xterm','LICENSE.xterm-addon-fit']
CUA = ['dsh-cua-windows.exe','LICENSE.txt','ThirdPartyNotices.txt']
BROWSER = ['manifest.json','background/activeDrag.js','background/serviceWorker.js','bridge/desktopBridge.js',
           'content/dragDetector.js','content/imageResolver.js']
RHINO = ['Rhino.Inside.LICENSE.txt'] + [v+'/'+n for v in ['8','9'] for n in ['Rhino.Inside.dll'] +
        ['InspirationDrawer.Rhino.Headless.'+end for end in ['exe','dll','deps.json','runtimeconfig.json']]]


def check(ok, message):
    if not ok: raise ValueError(message)


def safe_name(name):
    p = name.split('/')
    check(all(s not in ('','.','..') and not s.endswith(('.', ' ')) and not PureWindowsPath(s).is_reserved()
              and not re.search(r'[\\:*?"<>|\x00-\x1f\x7f]', s) for s in p), f'Unsafe relative name: {name!r}')
    return name


def local_path(root, value):
    p = Path(os.path.abspath(root / value))
    check(re.fullmatch('[A-Za-z]:', p.drive), 'Only local drive paths are accepted')
    return p


@lru_cache(maxsize=None)
def directory(p):
    if p.parent != p: directory(p.parent)
    s = p.lstat()
    check(stat.S_ISDIR(s.st_mode) and not (s.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT), f'Not a plain directory: {p}')
    return p


def regular(p, *, cargo=False):
    directory(p.parent)
    s = p.lstat()
    check(stat.S_ISREG(s.st_mode) and not (s.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
          and (cargo or s.st_nlink == 1), f'Not an ordinary input file: {p}')
    return p


def digest(stream, algo='sha256'):
    return hashlib.file_digest(stream, algo).hexdigest()


def sha(p):
    with p.open('rb') as f: return digest(f)


def allowed(name):
    parts = name.lower().split('/')
    return not (any(p.startswith('.') or p in ('test','tests','__tests__','fixtures','examples','benchmark','benchmarks',
                    '__pycache__','coverage') for p in parts)
        or parts[-1] in ('auth.json','credentials.json','secrets.json','id_rsa','id_ed25519','npm-debug.log')
        or re.search(r'\.(?:env|pem|key|p12|pfx|db|sqlite3?|log|zip|pdb|map|bak|tmp|tsbuildinfo)$|\.(test|spec)\.[cm]?[jt]sx?$',parts[-1])
        or re.search(r'/(?:prebuilds/(?!win32-x64/)[^/]+|win10-arm64)/|/fastlist-[^/]+-x86\.exe$', '/'+name.lower()))


# Resolve *without importing* any staged code. Acorn handles multiline imports, re-exports, attributes and
# literal dynamic imports. import.meta.resolve alone can return nonexistent targets or climb out to repo node_modules.
GRAPH = r"""
import fs from 'node:fs'; import path from 'node:path'; import {fileURLToPath,pathToFileURL} from 'node:url';
import {isBuiltin,createRequire} from 'node:module'; import {createHash} from 'node:crypto';
if (process.platform!=='win32'||process.arch!=='x64'||Number(process.versions.node.split('.')[0])<24)throw Error('Development Node 24+ (Windows x64) required');
const [parser,rt,host,...queue]=process.argv.slice(1), {parse}=await import(pathToFileURL(parser));
const owned=new Set(),vendor=new Set(),digests={}; const slash=s=>s.replaceAll('\\','/');
function plain(file, root=rt) {
 const rel=path.relative(root,file); if (!rel || rel.startsWith('..') || path.isAbsolute(rel) ||
   fs.realpathSync.native(file).toLowerCase()!==file.toLowerCase() || !fs.lstatSync(file).isFile() || fs.lstatSync(file).nlink!==1) throw Error('Missing/linked/outside runtime: '+file);
 return slash(rel);
}
for(const rel of queue){ if(owned.has(rel))continue;
 const f=path.join(rt,rel),url=pathToFileURL(f); plain(f); owned.add(rel);
 const root=['session-commands.mjs','windows-native-runtime.mjs','panel-test-react.js'].includes(rel)?rt:host;
 const src=path.join(root,rel); plain(src,root); const bytes=fs.readFileSync(src),text=bytes.toString('utf8');
 digests[rel]=createHash('sha256').update(bytes).digest('hex');
 if(rel.endsWith('.json')){JSON.parse(text);continue;}
 const ast=parse(text,{ecmaVersion:'latest',sourceType:rel.endsWith('.cjs')?'commonjs':'module',allowHashBang:true});
 function take(arg,kind){
   const s=arg?.type==='Literal'?arg.value:arg?.type==='TemplateLiteral'&&!arg.expressions.length?arg.quasis[0].value.cooked:null;
   // Existing feature hosts check versions of locked packages selected from a local name list.
   if(typeof s!=='string'){
     if(kind==='import' && rel==='features/design-memory-graph.mjs' &&
        text.slice(arg.start,arg.end)==="new URL('./store.js', import.meta.resolve('dsh-memory')).href"){
       const entry=fileURLToPath(import.meta.resolve('dsh-memory',url));
       const store=plain(path.join(path.dirname(entry),'store.js'));
       if(store!=='node_modules/dsh-memory/lib/store.js')throw Error('Unexpected DSH memory store resolution: '+store);
       vendor.add(store); return;
     }
     if(kind==='require' && ['features/interaction.mjs','features/planning.mjs'].includes(rel) && arg?.type==='TemplateLiteral' && arg.expressions.length===1 && arg.quasis[0].value.raw==='@deepseek-ai/' && arg.quasis[1].value.raw==='/package.json')return;
     throw Error('Non-literal '+kind+' dependency in '+rel+'; audit before shipping');
   }
   if(kind==='url' && s==='.')return;
   if(isBuiltin(s))return;
   if(/^(\.\/|\.\.\/)/.test(s)){
     const child=plain(path.resolve(path.dirname(f),s)); if(child.startsWith('node_modules/')||!/[.](?:[cm]?js|json)$/.test(child))throw Error('Unexpected host dependency: '+child);
     queue.push(child); return;
   }
   if(!/^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/[\w.-]+)*$/.test(s) || s.split('/').includes('..'))throw Error('Non-package import: '+s);
   const pkg=s.split('/').slice(0,s.startsWith('@')?2:1).join('/'); plain(path.join(rt,'node_modules',pkg,'package.json'));
   const dest=kind==='require'?createRequire(url).resolve(s):fileURLToPath(import.meta.resolve(s,url));
   const local=plain(dest); if(!local.startsWith('node_modules/'))throw Error('Package escaped runtime: '+s); vendor.add(local);
 }
 function walk(n){if(!n||typeof n!=='object')return;
   if(['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration','ImportExpression'].includes(n.type)&&n.source)take(n.source,'import');
   if(n.type==='CallExpression' && ['require','requireHost'].includes(n.callee?.name))take(n.arguments[0],'require');
   if(n.type==='NewExpression' && n.callee?.name==='URL' && n.arguments[1]?.object?.type==='MetaProperty')take(n.arguments[0],'url');
   for(const x of Object.values(n))if(Array.isArray(x))x.forEach(walk);else if(x?.type)walk(x);
 } walk(ast);
} console.log(JSON.stringify({owned:[...owned],vendor:[...vendor],digests}));
"""


def applicable(value, expected):
    a = value if isinstance(value,list) else [value] if value else []
    return '!'+expected not in a and (not any(not v.startswith('!') for v in a) or expected in a)


def official(plan, host, rt, cache):
    raw_lock = regular(host/'package-lock.json').read_bytes(); lock = json.loads(raw_lock); pkg = json.loads(regular(host/'package.json').read_bytes())
    slots = lock['packages']; root = slots['']; deps = pkg['dependencies']; opt = pkg['optionalDependencies']
    check(lock['lockfileVersion']==3 and root['dependencies']==deps and root['optionalDependencies']==opt, 'Host and npm lock disagree')
    check(all(deps.get('@deepseek-ai/'+n)==DSH for n in ['dsh-agent-loop','dsh-api-session-controller','dsh-cua-windows']), 'Wrong official Harness release')
    memory_commit = '3bbbe5320d6e56d1e3a51001993b237896f2bb54'
    memory_source = f'https://codeload.github.com/qwert702/dsh-memory/tar.gz/{memory_commit}'
    for n,v in (deps|opt).items():
        meta = slots['node_modules/'+n]
        pinned = (v == meta['resolved'] == memory_source and meta['version'] == '2.1.0') if n == 'dsh-memory' else meta['version'] == v
        check(pinned, f'Unpinned host dependency: {n}')
    for slot,meta in slots.items():
        if not slot or not applicable(meta.get('os'),'win32') or not applicable(meta.get('cpu'),'x64'): continue
        check(re.fullmatch(r'(?:node_modules/(?:@[\w.-]+/)?[\w.-]+)(?:/node_modules/(?:@[\w.-]+/)?[\w.-]+)*',slot), f'Invalid npm slot: {slot}')
        name = slot.rsplit('node_modules/',1)[1]; isnode = name=='node-win-x64'
        check(not name.startswith('@deepseek-ai/dsh-') or meta['version']==DSH, f'Mixed official versions: {slot}')
        memory = slot == 'node_modules/dsh-memory' and meta['resolved'] == memory_source
        sri = meta['integrity']; check(sri.startswith('sha512-') and (memory or meta['resolved'].startswith('https://registry.npmjs.org/')), f'Unexpected package origin or integrity: {slot}')
        expected_prefixes = ('package', name.split('/')[-1], f'dsh-memory-{memory_commit}') if memory else ('package', name.split('/')[-1])
        key = base64.b64decode(sri[7:],validate=True).hex(); check(len(key)==128,'Invalid npm integrity')
        blob = cache/'_cacache/content-v2/sha512'/key[:2]/key[2:4]/key[4:]
        check(blob.is_file(), f'Offline tarball unavailable for {name}@{meta["version"]}; pass the build cache via -NpmCache')
        with regular(blob).open('rb') as f:
            check(digest(f,'sha512')==key, f'Corrupt cached tarball: {slot}'); f.seek(0)
            manifest_ok = False
            package_prefix = None
            package_members = {}
            with tarfile.open(fileobj=f,mode='r|gz') as tar:
                for m in tar:
                    if m.isdir(): continue
                    prefix, sep, member = m.name.removeprefix('./').partition('/')
                    # Scoped packages published with a named archive root (including @types) are valid npm tarballs.
                    if package_prefix is None: package_prefix = prefix
                    check(m.isfile() and sep and prefix == package_prefix and prefix in expected_prefixes,
                          f'Unexpected package member in {slot}: {m.name}')
                    rel = safe_name(member.removeprefix('./')); dest = 'node.exe' if isnode else slot+'/'+rel
                    if rel=='package.json':
                        raw = tar.extractfile(m).read(); doc=json.loads(raw)
                        check(doc['name']==meta.get('name',name) and doc['version']==meta['version'], f'Wrong package identity: {slot}')
                        manifest_ok=True; checksum=hashlib.sha256(raw).hexdigest()
                    elif (isnode and rel!='bin/node.exe') or not allowed(rel): continue
                    else: checksum=digest(tar.extractfile(m))
                    # Some npm releases contain both package/./file and package/file with the same bytes.
                    if rel in package_members:
                        check(package_members[rel]==checksum, f'Conflicting normalized tarball member: {slot}/{rel}')
                        continue
                    package_members[rel]=checksum
                    if not isnode or rel=='bin/node.exe': plan(RT+dest, rt/dest, checksum)
            check(manifest_ok, f'Missing package identity: {slot}')
    return hashlib.sha256(raw_lock).hexdigest(), opt['node-win-x64']


def current_exe(root, exe, start, version):
    target=root/'src-tauri/target'
    check(exe.name==APP+'.exe' and exe.is_relative_to(target) and exe.parent.name in ('debug','release'),
          'Expected the named -dsh-turn-preview.exe in its Cargo debug/release profile, never a delivery copy')
    regular(exe,cargo=True); cargo=regular(exe.parent/'deps/inspiration_drawer.exe',cargo=True)
    built=exe.stat().st_mtime; check(0 < start <= built <= time.time()+2, 'EXE predates final build or has a future timestamp')
    check(cargo.stat().st_mtime >= start, 'Current Cargo image predates the build fence')
    for profile in ('debug','release'):
        other=exe.parent.parent/profile/exe.name
        if other.is_file(): check(regular(other,cargo=True).stat().st_mtime<=built, f'A newer named build exists: {other}')
    # Do not accept a renamed older exe or one left over after a later incremental compile in this profile.
    h=sha(exe); check(h==sha(cargo), 'Named EXE differs from the current Cargo-linked image')
    # Tauri's compile-time config is recorded by the exact build script referenced by rustc dep-info.
    # Checking strings alone would accept an identifier with the right prefix (or one mentioned in dead code).
    dep=regular(cargo.with_suffix('.d')).read_text('utf-8'); outs=re.findall(r'^# env-dep:OUT_DIR=(.+)$',dep,re.M)
    check(len(outs)==1, 'Missing or ambiguous Cargo OUT_DIR in dep-info'); out=Path(outs[0])
    check(out.parent.parent==exe.parent/'build' and out.name=='out' and re.fullmatch('inspiration-drawer-[0-9a-f]+',out.parent.name), 'Unexpected Cargo OUT_DIR')
    fp=regular(exe.parent/'.fingerprint'/out.parent.name/'run-build-script-build-script-build.json')
    configs=[item['RerunIfEnvChanged']['val'] for item in json.loads(fp.read_bytes())['local']
             if item.get('RerunIfEnvChanged',{}).get('var')=='TAURI_CONFIG']
    check(len(configs)==1 and configs[0], 'Missing compile-time TAURI_CONFIG'); cfg=json.loads(configs[0])
    check(cfg.get('identifier')==IDENT and cfg.get('mainBinaryName')==APP and cfg.get('version',version)==version,
          'Compiled identifier/mainBinaryName/version is not the company Turn preview')
    check(cfg.get('plugins',{}).get('updater',{}).get('endpoints')==[] and cfg.get('bundle',{}).get('createUpdaterArtifacts') is False,
          'Company preview requires empty updater endpoints and createUpdaterArtifacts=false')
    with exe.open('rb') as f, mmap.mmap(f.fileno(),0,access=mmap.ACCESS_READ) as b:
        off=struct.unpack_from('<I',b,60)[0]; check(b[:2]==b'MZ' and b[off:off+6]==b'PE\0\0\x64\x86'
            and b[off+24:off+26]==b'\x0b\x02', 'Expected a Windows AMD64 PE32+ executable')
        for marker in (APP, version, IDENT, 'turn-worker.mjs', 'desktop_dsh_turn'):
            check(b.find(marker.encode('ascii'))>=0, f'Expected compiled marker not found: {marker}')
        for retired in (b'activate_byok_unlock', b'get_byok_unlock_status', b'agent_codex_request', b'agent_test_api_connection'):
            check(b.find(retired)<0, 'Compiled image contains a retired personal-provider command')
    def fresh(p): check(p.stat().st_mtime <= built, f'Build input newer than named EXE: {p}')
    for name in ('src-tauri/tauri.conf.json','src-tauri/Cargo.toml','src-tauri/Cargo.lock','src-tauri/build.rs',
                 'package.json','package-lock.json','vite.config.ts','index.html','note.html'):
        fresh(regular(root/name))
    frontend_built = regular(root/'dist/index.html').stat().st_mtime
    for folder in ('src','src-tauri/src','dist'):
        for base, dirs, files in os.walk(directory(root/folder),followlinks=False):
            for d in dirs: directory(Path(base)/d)
            for n in files:
                if not re.search(r'\.(?:test|spec)\.',n) and Path(n).suffix in ('.rs','.js','.ts','.tsx','.css','.html','.json','.wasm'):
                    source = regular(Path(base)/n)
                    fresh(source)
                    if folder == 'src':
                        check(source.stat().st_mtime <= frontend_built, f'Frontend build predates source: {source}')
    return h


def verify(zpath, expected_set=None, trusted=None):
    regular(zpath); stem=zpath.stem; prefix=stem+'/'
    check(zpath.suffix=='.zip' and re.fullmatch(r'InspirationDrawer-DSH-Turn-Preview-[\w.-]+-win-x64', stem), 'Not a DSH Turn preview ZIP')
    archive_sha=sha(zpath); sidefile=regular(Path(str(zpath)+'.sha256')); check(sidefile.stat().st_size<=512, 'Oversized SHA-256 sidecar')
    side=sidefile.read_text('utf-8')
    check(side==f'{archive_sha}  {zpath.name}\n' and (not trusted or trusted.lower()==archive_sha), 'ZIP SHA-256 mismatch')
    with zipfile.ZipFile(zpath) as z:
        entries={}; seen=set()
        for item in z.infolist():
            check(item.filename.startswith(prefix) and not item.is_dir() and not stat.S_ISLNK(item.external_attr>>16), 'Unexpected ZIP layout')
            name=safe_name(item.filename[len(prefix):]); check(name.casefold() not in seen, f'Duplicate ZIP entry: {name}')
            seen.add(name.casefold()); entries[name]=item
        check(MANIFEST in entries and entries[MANIFEST].file_size <= 8*1024**2, 'Missing or oversized manifest')
        listed={}
        for line in z.read(entries.pop(MANIFEST)).decode('utf-8').splitlines():
            m=re.fullmatch(r'([0-9a-f]{64})  (.+)',line); check(m is not None and m[2] not in listed,'Malformed or duplicate manifest row')
            listed[m[2]]=m[1]
        check(entries.keys()==listed.keys() and (expected_set is None or listed==expected_set), 'Manifest/file set or source hashes disagree')
        required={APP+'.exe','cloudflared.exe','BUILD-INFO.json',*(RT+x for x in [*ENTRIES,*GENERATED,'node.exe','package.json']),
                  *(RT+'cua/'+x for x in CUA), *('chat-harness/'+x for x in NOTICES),
                  *('browser-extension/'+x for x in BROWSER), *('rhino-headless/'+x for x in RHINO)}
        required.update(RT+'node_modules/@deepseek-ai/'+n+'/package.json' for n in ['dsh-agent-loop','dsh-api-session-controller','dsh-cua-windows'])
        check(required<=entries.keys(), 'Mandatory payload missing from archive')
        for name in entries:
            check(allowed(name) and (name in required or name=='README.txt' or name==RT+'plugin-panel-client/LICENSE.rhino3dm.txt' or name.startswith(RT+'node_modules/') or
                  (name.startswith(RT) and name.endswith(('.js','.mjs','.cjs','.json')))), f'Excluded or out-of-scope ZIP member: {name}')
        for name,item in entries.items():
            with z.open(item) as f: check(digest(f)==listed[name], f'Manifest SHA-256 mismatch: {name}')
        info=json.loads(z.read(entries['BUILD-INFO.json']))
        check(info['identifier']==IDENT and info['harnessVersion']==DSH and info['exeSha256']==listed[APP+'.exe'], 'Invalid build information')
    return archive_sha,len(listed)


def pack(root, exe_arg, rt_arg, cache_arg, tag, started, node):
    tauri=root/'src-tauri'; target=tauri/'target'; host=tauri/'harness-host'
    exe=local_path(root,exe_arg); harness=local_path(root,rt_arg); rt=harness/'runtime'; cache=local_path(root,cache_arg)
    check(harness.name=='chat-harness' and harness.is_relative_to(target), 'HarnessRoot must be the staged chat-harness under src-tauri/target')
    app_version=json.loads(regular(tauri/'tauri.conf.json').read_bytes())['version']
    check(re.fullmatch(r'\d+\.\d+\.\d+',app_version) and app_version==json.loads(regular(root/'package.json').read_bytes())['version'], 'App versions disagree')
    check(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9-]{0,47}',tag),'Invalid package tag')
    stem=f'InspirationDrawer-DSH-Turn-Preview-{app_version}-{tag}-win-x64'; parent=root/'outputs'; final=parent/stem
    directory(root)
    if os.path.lexists(parent): directory(parent)
    check(not os.path.lexists(final), f'Refusing to overwrite {final}')
    fence=int(started)/1000; build_sha=current_exe(root,exe,fence,app_version); directory(rt)
    files={}; hashes={}; seen=set(); references={}
    def add(name, source, expected=None):
        safe_name(name); check(name.casefold() not in seen and allowed(name),f'Duplicate or excluded member: {name}')
        seen.add(name.casefold())
        if isinstance(source,bytes): expected=hashlib.sha256(source).hexdigest()
        else:
            regular(source,cargo=source==exe)
            if expected is None:
                check(source.stat().st_size>0, f'Empty resource: {source}'); expected=sha(source)
        files[name]=source; hashes[name]=expected
    def matched(name, source, reference):
        check(regular(reference).stat().st_size>0, f'Empty reference: {reference}')
        references[reference]=sha(reference); add(name,source,references[reference])
    add(exe.name,exe,build_sha); add('cloudflared.exe',root/'cloudflared.exe')
    for rel in RHINO: add('rhino-headless/'+rel,tauri/'resources/rhino-headless'/rel)
    ext=root/'browser-extension'; ext_manifest=json.loads(regular(ext/'build/manifest.json').read_bytes())
    bg=ext_manifest['background']['service_worker']; scripts={s for c in ext_manifest['content_scripts'] for s in c.get('js',[])+c.get('css',[])}
    check(ext_manifest['manifest_version']==3 and {bg}|scripts<=set(BROWSER), 'Extension manifest references unreviewed resources')
    for rel in BROWSER:
        if rel=='manifest.json': add('browser-extension/'+rel,ext/'build'/rel)
        else: matched('browser-extension/'+rel,ext/'build'/rel,ext/'src'/rel)
    for n in NOTICES:
        ref=({'LICENSE.xterm':root/'node_modules/@xterm/xterm/LICENSE','LICENSE.xterm-addon-fit':root/'node_modules/@xterm/addon-fit/LICENSE'}
             .get(n,tauri/'resources/chat-harness'/n))
        matched('chat-harness/'+n,harness/n,ref)
    for n in CUA: matched(RT+'cua/'+n,rt/'cua'/n,target/'harness-cua'/n)
    matched(RT+'package.json',rt/'package.json',host/'package.json')
    # The Node adapter entry is already followed through the worker graph.
    for file in ['package.json', 'client.js', 'cad-worker.js', 'rhino-mesh.js', 'LICENSE.rhino3dm.txt']:
        name = 'plugin-panel-client/' + file
        matched(RT+name, rt/name, host/name)
    for n in [*ENTRIES,*GENERATED]: regular(rt/n)
    for n,pin in GENERATED.items():
        raw=(rt/n).read_bytes(); normalized=re.sub(rb'(?m)^// src-tauri/(?:harness-host|target/dsh-node-[a-zA-Z0-9]{6})/node_modules/',b'// node_modules/',raw)
        check(hashlib.sha256(normalized).hexdigest()==pin, f'Unreviewed or wrong-version generated official bundle: {n}')
        add(RT+n,rt/n,hashlib.sha256(raw).hexdigest())
    parser=regular(root/'node_modules/acorn/dist/acorn.mjs')
    env={k:v for k,v in os.environ.items() if k.upper() in ('SYSTEMROOT','WINDIR')}
    probe=subprocess.run([node,'--experimental-import-meta-resolve','--input-type=module','-e',GRAPH,
                str(parser),str(rt),str(host),*ENTRIES,*GENERATED],cwd=root,env=env,timeout=60,capture_output=True,encoding='utf-8')
    if probe.returncode:
        detail=next((line for line in probe.stderr.splitlines() if re.match(r'^(?:\w*Error)(?: \[.*?\])?:',line)), 'parser/resolution failed')
        raise ValueError('Worker dependency graph: '+detail)
    graph=json.loads(probe.stdout)
    for n in graph['owned']:
        if n not in GENERATED: matched(RT+n,rt/n,host/n)
        check(graph['digests'][n]==hashes[RT+n], f'Host changed while resolving dependencies: {n}')
    lock_sha,node_version=official(add,host,rt,cache)
    for n in ['node.exe', *graph['vendor']]: check(RT+n in files, f'Resolved dependency is not in the verified Windows payload: {n}')
    info={'identifier':IDENT,'version':app_version,'exeSha256':build_sha,'harnessVersion':DSH,'nodeVersion':node_version,
          'hostLockSha256':lock_sha,'buildStartedUtc':datetime.datetime.fromtimestamp(int(started)/1000,datetime.timezone.utc).isoformat()}
    add('BUILD-INFO.json',(json.dumps(info,indent=2)+'\n').encode())
    add('README.txt',f'公司内测版。请完整解压到本机目录，保留同目录资源，再启动 {APP}.exe。\n本版沿用公司内测数据目录。用独立 Windows 账户启动即可获得空白测试环境。\n请使用灵感抽屉钱包账户登录。云端模型调用统一由钱包服务处理，复杂任务的多轮模型调用分别计量。\n'.encode('utf-8'))
    # A hidden sibling is never treated as a delivery. Publish both files with a single non-replacing Windows rename.
    parent.mkdir(exist_ok=True); directory(parent)
    tmp=Path(tempfile.mkdtemp(dir=parent,prefix='.pending-dsh-turn-')); zpath=tmp/(stem+'.zip'); side=Path(str(zpath)+'.sha256')
    try:
        with zipfile.ZipFile(zpath,'x',compression=zipfile.ZIP_DEFLATED,compresslevel=3,allowZip64=True) as z:
            for name,src in sorted(files.items()):
                with (io.BytesIO(src) if isinstance(src,bytes) else regular(src,cargo=src==exe).open('rb')) as f, z.open(stem+'/'+name,'w') as out:
                    h=hashlib.sha256()
                    while chunk:=f.read(1024**2): h.update(chunk); out.write(chunk)
                    check(h.hexdigest()==hashes[name], f'Stale/changed component: {name}')
            z.writestr(stem+'/'+MANIFEST,''.join(f'{h}  {name}\n' for name,h in sorted(hashes.items())).encode())
        side.write_text(f'{sha(zpath)}  {zpath.name}\n','utf-8',newline='\n'); h,count=verify(zpath,hashes)
        directory.cache_clear()
        check(current_exe(root,exe,fence,app_version)==build_sha and sha(regular(host/'package-lock.json'))==lock_sha
              and all(sha(regular(p))==h0 for p,h0 in references.items()), 'Build, source or lock changed during packaging')
        tmp.rename(final)  # Windows MoveFileEx without REPLACE_EXISTING. Never delete a pre-existing delivery.
    finally:
        if tmp.exists():
            directory.cache_clear(); directory(tmp); check(tmp.parent==parent and tmp.name.startswith('.pending-dsh-turn-'),'Unexpected temporary path')
            side.unlink(missing_ok=True); zpath.unlink(missing_ok=True); tmp.rmdir()
    print(f'ZIP: {final/zpath.name}\nSHA256: {h}\nVerified payload files: {count}')


try:
    check(sys.version_info >= (3,11),'Python 3.11 or later required'); root=local_path(Path.cwd(),sys.argv[2])
    if sys.argv[1]=='verify':
        h,n=verify(local_path(root,sys.argv[3]),trusted=sys.argv[4] if len(sys.argv)>4 else None); print(f'Verified {n} payload files; ZIP SHA256: {h}')
    else: pack(root,*sys.argv[3:])
except (ValueError,OSError,KeyError,EOFError,RuntimeError,subprocess.SubprocessError,tarfile.TarError,zipfile.BadZipFile,struct.error) as exc:
    sys.exit(f'DSH Turn QA refused: {exc}')
'@
$program | & $python -I -S -B -X utf8 - @argv
if ($LASTEXITCODE -ne 0) { throw "DSH Turn packaging/verification failed ($LASTEXITCODE). No delivery was published by this run." }
