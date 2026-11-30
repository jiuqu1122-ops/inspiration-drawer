import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASELINE = '4b399c39a6d1479cd84ca591b4d7c88e24d38a96';
// Pin the SDK (including its implicit ILLink.Tasks dependency for single-file publish).
const SDK = '10.0.404';
const [checkout, sync, ...extra] = process.argv.slice(2);
if (!checkout || (sync !== undefined && sync !== '--sync-resources') || extra.length) {
  throw new Error('Usage: npm run build:chat-harness:computer -- <DeepSeek Harness checkout> [--sync-resources]');
}
const source = resolve(checkout);
const revision = execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (revision !== BASELINE) throw new Error(`Expected DeepSeek Harness ${BASELINE}`);
const scripts = dirname(fileURLToPath(import.meta.url));
const tauri = resolve(scripts, '../src-tauri');
const helper = 'dsh-cua-windows.exe';

// A reader gets the old file or the complete new file. A sharing violation is an error;
// never truncate a live image, stop a process, or use the debug runtime as a staging area.
function install(file, destination) {
  const pending = `${destination}.${randomUUID()}.tmp`;
  try {
    copyFileSync(file, pending);
    renameSync(pending, destination);
  } finally { rmSync(pending, { force: true }); }
}

const temp = realpathSync(tmpdir());
const work = mkdtempSync(join(temp, 'drawer-cua-build-'));
try {
  const run = (command, args, options) => execFileSync(command, args, { cwd: work, stdio: 'inherit', windowsHide: true, ...options });
  // Archive committed blobs, not local edits, restore outputs or installed dependencies.
  run('git', ['-C', source, '-c', 'core.autocrlf=false', 'archive', '--format=tar', '-o', join(work, 'native.tar'),
    `${BASELINE}:packages/experimental/cua-windows/native`]);
  run('tar', ['-xf', 'native.tar']);
  const focusPatch = readFileSync(join(scripts, 'harness-cua-window-focus.patch'), 'utf8').replace(/\r\n/g, '\n');
  run('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=error', '-'], {
    input: focusPatch, stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, GIT_CEILING_DIRECTORIES: temp },
  });

  const dotnet = process.env.INSPIRATION_HARNESS_DOTNET || 'dotnet';
  const sdks = execFileSync(dotnet, ['--list-sdks'], { cwd: work, encoding: 'utf8' });
  const sdkPath = sdks.split(/\r?\n/).find(line => line.startsWith(`${SDK} [`))?.match(/\[(.+)\]$/)?.[1];
  if (!sdkPath) throw new Error(`Set INSPIRATION_HARNESS_DOTNET to a dotnet host with SDK ${SDK}`);
  writeFileSync(join(work, 'global.json'), JSON.stringify({ sdk: { version: SDK, rollForward: 'disable' } }));
  const sdkRoot = dirname(sdkPath);
  const cache = process.env.NUGET_PACKAGES || join(homedir(), '.nuget', 'packages');
  console.log(`Building Windows helper from ${BASELINE} with .NET SDK ${SDK}`);
  run(dotnet, ['publish', 'entry/CuaWindows.csproj', '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true',
    '--disable-build-servers', '-o', 'publish', '-p:EnableWindowsTargeting=true', '-p:PublishSingleFile=true',
    '-p:IncludeNativeLibrariesForSelfExtract=true', '-p:RestoreLockedMode=true', `-p:PathMap=${work}=/_/cua`,
    ...(existsSync(cache) ? [`-p:RestoreFallbackFolders=${cache}`] : []),
  ], { env: { ...process.env, DOTNET_ROOT: sdkRoot, DOTNET_CLI_HOME: work, DOTNET_NOLOGO: '1',
    DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false', DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true',
    NUGET_PACKAGES: join(work, 'packages'), NUGET_HTTP_CACHE_PATH: join(work, 'http-cache') } });

  const output = join(tauri, 'target', 'harness-cua');
  mkdirSync(output, { recursive: true });
  install(join(work, 'publish', helper), join(output, helper));
  for (const name of ['LICENSE.txt', 'ThirdPartyNotices.txt']) install(join(sdkRoot, name), join(output, name));
  if (sync) {
    // The resource runtime must already be packaged. Update only this pair, worker first:
    // an older helper then fails the capability check even if the next rename is refused.
    const runtime = join(tauri, 'resources', 'chat-harness', 'runtime');
    const cua = join(runtime, 'cua');
    if (realpathSync.native(cua) !== cua) throw new Error(`Refusing redirected runtime: ${cua}`);
    install(join(tauri, 'harness-host', 'local-tools.mjs'), join(runtime, 'local-tools.mjs'));
    install(join(output, helper), join(cua, helper));
    console.log(`Updated local-tools.mjs and ${helper} in ${runtime}`);
  }
} finally {
  if (realpathSync(work) !== work || dirname(work) !== temp) throw new Error('Unexpected build cleanup directory');
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
