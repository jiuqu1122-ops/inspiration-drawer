import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CUA_BUILD, writeCuaManifest } from './harness-cua-package.mjs';

const { commit: BASELINE, sdk: SDK } = CUA_BUILD;
// The alpha.4 helper targets net48 and needs its complete published DLL/config payload.
const [checkout, ...extra] = process.argv.slice(2);
if (!checkout || extra.length) {
  throw new Error('Usage: npm run build:chat-harness:computer -- <DeepSeek Harness checkout>; package the complete payload instead of synchronizing an active runtime');
}
const source = resolve(checkout);
const revision = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (revision !== BASELINE) throw new Error(`Expected DeepSeek Harness ${BASELINE}`);
const scripts = dirname(fileURLToPath(import.meta.url));
const tauri = resolve(scripts, '../src-tauri');

// A reader gets the old file or the complete new file. A sharing violation is an error;
// never truncate a live image, stop a process, or use the debug runtime as a staging area.
function install(file, destination) {
  const pending = `${destination}.${randomUUID()}.tmp`;
  try {
    copyFileSync(file, pending);
    renameSync(pending, destination);
  } finally { rmSync(pending, { force: true }); }
}

const target = join(tauri, 'target');
mkdirSync(target, { recursive: true });
const temp = realpathSync(target);
const work = mkdtempSync(join(temp, 'drawer-cua-build-'));
try {
  const run = (command, args, options) => execFileSync(command, args, { cwd: work, stdio: 'inherit', windowsHide: true, ...options });
  // Archive committed blobs, not local edits, restore outputs or installed dependencies.
  run('git', ['-C', source, '-c', 'core.autocrlf=false', 'archive', '--format=tar', '-o', join(work, 'native.tar'),
    `${BASELINE}:packages/experimental/cua-windows/native`]);
  run('tar', ['-xf', 'native.tar']);
  const focusPatch = readFileSync(join(scripts, 'harness-cua-window-focus.patch'), 'utf8').replace(/\r\n/g, '\n');
  run('git', ['-c', 'core.autocrlf=false', 'apply', '--check', '--whitespace=error', '-'], {
    input: focusPatch, stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, GIT_CEILING_DIRECTORIES: temp },
  });
  run('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=error', '-'], {
    input: focusPatch, stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, GIT_CEILING_DIRECTORIES: temp },
  });

  const dotnet = process.env.INSPIRATION_HARNESS_DOTNET || 'dotnet';
  const sdks = execFileSync(dotnet, ['--list-sdks'], { cwd: work, encoding: 'utf8' });
  const sdkPath = sdks.split(/\r?\n/).find(line => line.startsWith(`${SDK} [`))?.match(/\[(.+)\]$/)?.[1];
  if (!sdkPath) throw new Error(`Set INSPIRATION_HARNESS_DOTNET to a dotnet host with SDK ${SDK}`);
  writeFileSync(join(work, 'global.json'), JSON.stringify({ sdk: { version: SDK, rollForward: 'disable' } }));
  const sdkRoot = dirname(sdkPath);
  const cacheRoot = join(temp, 'harness-cua-cache');
  const cache = process.env.NUGET_PACKAGES || join(cacheRoot, 'packages');
  console.log(`Building Windows helper from ${BASELINE} with .NET SDK ${SDK}`);
  const buildOptions = { env: { ...process.env, DOTNET_ROOT: sdkRoot, DOTNET_CLI_HOME: work, DOTNET_NOLOGO: '1',
    DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true',
    NUGET_PACKAGES: cache, NUGET_HTTP_CACHE_PATH: join(cacheRoot, 'http-cache'), TEMP: work, TMP: work } };
  run(dotnet, ['publish', 'entry/CuaWindows.csproj', '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true',
    '--disable-build-servers', '-o', 'publish', '-p:EnableWindowsTargeting=true',
    '-p:RestoreLockedMode=true', `-p:PathMap=${work}=/_/cua`,
  ], buildOptions);
  const publish = join(work, 'publish');
  // Validate the actual net48 assets. The upstream net10 test target selects a
  // different JSON assembly version and cannot reference this net48 security patch.
  const verification = join(work, 'protocol-checks');
  cpSync(publish, verification, { recursive: true });
  const probe = join(verification, 'drawer-cua-protocol-check.exe');
  const frameworkReferences = join(cache, 'microsoft.netframework.referenceassemblies.net48', '1.0.3', 'build', '.NETFramework', 'v4.8');
  run(dotnet, [join(sdkPath, SDK, 'Roslyn', 'bincore', 'csc.dll'), '/nologo', '/noconfig', '/nostdlib+', '/target:exe', `/out:${probe}`,
    ...['mscorlib.dll', 'System.dll', 'System.Core.dll'].map(name => `/reference:${join(frameworkReferences, name)}`),
    ...['CuaProtocol.dll', 'System.Text.Json.dll', 'System.Memory.dll'].map(name => `/reference:${join(verification, name)}`),
    join(scripts, 'tests', 'fixtures', 'harness-cua-protocol-check.cs')], buildOptions);
  copyFileSync(join(publish, 'dsh-cua-windows.exe.config'), `${probe}.config`);
  run(probe, [], buildOptions);
  for (const name of ['LICENSE.txt', 'ThirdPartyNotices.txt']) copyFileSync(join(sdkRoot, name), join(publish, name));
  const payload = writeCuaManifest(publish, { ...CUA_BUILD,
    patchSha256: createHash('sha256').update(focusPatch).digest('hex') });

  const output = join(target, 'harness-cua');
  mkdirSync(output, { recursive: true });
  if (realpathSync(output).toLowerCase() !== output.toLowerCase()) throw new Error('Refusing redirected CUA build output');
  for (const name of payload.files) {
    mkdirSync(dirname(join(output, name)), { recursive: true });
    install(join(publish, name), join(output, name));
  }
  console.log(`Built verified net48 CUA payload: ${payload.files.length} files in ${output}`);
} finally {
  if (realpathSync(work) !== work || dirname(work) !== temp || !/^drawer-cua-build-[a-z0-9]{6}$/i.test(relative(temp, work))) throw new Error('Unexpected build cleanup directory');
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
