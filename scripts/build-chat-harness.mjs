import { execFileSync } from 'node:child_process';
import { access, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { readCuaPayload } from './harness-cua-package.mjs';
import { prepareHarnessPrimaryRuntime } from './build-harness-primary-runtime.mjs';
import { buildKeyShotRuntime } from './build-keyshot-runtime.mjs';
import { prepareHarnessCadRuntime } from './build-harness-cad-runtime.mjs';
import { prepareHarnessMediaRuntime } from './build-harness-media-runtime.mjs';

// The CAD readers are loaded by fixed paths in the plugin worker. Upstream packages
// also publish sample models, development sources, and alternate architectures.
const cadDistribution = {
  'occt-import-js': ['package.json', 'dist/occt-import-js.js', 'dist/occt-import-js.wasm', 'dist/license.occt-import-js.txt', 'dist/license.occt.txt'],
  rhino3dm: ['package.json', 'rhino3dm.min.js', 'rhino3dm.wasm'],
  earcut: ['package.json', 'LICENSE', 'dist/earcut.min.js'],
};

if (process.platform !== 'win32' || process.arch !== 'x64') process.exit(0);
const root = fileURLToPath(new URL('../', import.meta.url));
const host = join(root, 'src-tauri', 'harness-host');
const canonicalResources = join(root, 'src-tauri', 'resources', 'chat-harness');
const target = join(root, 'src-tauri', 'target');
const staging = process.argv[2] === '--preview-root';
if (process.argv.length !== (staging ? 4 : 2)) throw new Error('Expected no arguments or --preview-root <new resources directory under src-tauri/target>');
const resources = staging ? resolve(process.argv[3]) : canonicalResources;
if (staging) {
  const rel = relative(target, resources);
  if (!rel || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) throw new Error('Preview must be under src-tauri/target');
  await mkdir(resources, { recursive: true });
}
if ((await realpath(resources)).toLowerCase() !== resolve(resources).toLowerCase()) throw new Error('Unexpected Harness resource directory');
const runtime = join(resources, 'runtime');
// An isolated preview neither replaces an active runtime nor reinstalls packages
// in a checkout in use by parallel tests.
const installDir = staging ? await mkdtemp(join(target, 'dsh-node-')) : host;
try {
  await buildHost();
} finally {
  if (staging) await removeStagingDependencies();
}

async function removeStagingDependencies() {
  const actual = await realpath(installDir);
  if (actual.toLowerCase() !== resolve(installDir).toLowerCase() || !/^dsh-node-[a-z0-9]{6}$/i.test(relative(target, actual))) throw new Error('Unexpected temporary dependency folder');
  await rm(actual, { recursive: true, force: true });
}

async function buildHost() {
  if (staging) for (const f of ['package.json','package-lock.json']) await copyFile(join(host,f),join(installDir,f));
  const modules = join(installDir, 'node_modules');
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('Use npm run build:chat-harness');
  execFileSync(process.execPath, [npm, 'ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund'], { cwd: installDir, stdio: 'inherit' });
  const nodePackage = join(modules, 'node-win-x64');
  const nodeMetadata = JSON.parse(await readFile(join(nodePackage, 'package.json'), 'utf8'));
  const nodeBinary = join(nodePackage, typeof nodeMetadata.bin === 'string' ? nodeMetadata.bin : nodeMetadata.bin.node);

  if (!staging && await access(runtime).then(() => true, () => false)) {
    if ((await realpath(runtime)).toLowerCase() !== join(canonicalResources,'runtime').toLowerCase()) throw new Error('Refusing to replace linked Harness runtime');
    await rm(runtime, { recursive: true });
  }
  await mkdir(runtime); // also rejects existing/stale preview outputs
  if (staging) for (const f of ['DeepSeek-THIRD_PARTY_NOTICES.md','LICENSE.DeepSeek','LICENSE.Node.js','LICENSE.dsh-images','LICENSE.dsh-ui-design']) await copyFile(join(canonicalResources,f),join(resources,f));
  await copyFile(nodeBinary, join(runtime, 'node.exe'));
  for (const [name, file] of [['xterm', 'LICENSE.xterm'], ['addon-fit', 'LICENSE.xterm-addon-fit']]) {
    await copyFile(join(root, 'node_modules', '@xterm', name, 'LICENSE'), join(resources, file));
  }
  await build({
    entryPoints: [join(root, 'scripts', 'plugin-test-react.ts')], outfile: join(runtime, 'panel-test-react.js'),
    bundle: true, minify: true, format: 'iife', platform: 'browser', legalComments: 'eof',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  await copyFile(join(host, 'worker.mjs'), join(runtime, 'worker.mjs'));
  await copyFile(join(host, 'turn-worker.mjs'), join(runtime, 'turn-worker.mjs'));
  await copyFile(join(host, 'runtime-recovery.mjs'), join(runtime, 'runtime-recovery.mjs'));
  await copyFile(join(host, 'verify-artifact.mjs'), join(runtime, 'verify-artifact.mjs'));
  await copyFile(join(host, 'tool-policies.json'), join(runtime, 'tool-policies.json'));
  await copyFile(join(host, 'local-tools.mjs'), join(runtime, 'local-tools.mjs'));
  await copyFile(join(host, 'capabilities.mjs'), join(runtime, 'capabilities.mjs'));
  await copyFile(join(host, 'plugin-panels.mjs'), join(runtime, 'plugin-panels.mjs'));
  await cp(join(host, 'plugin-panel-client'), join(runtime, 'plugin-panel-client'), { recursive: true });
  await copyFile(join(host, 'features-host.mjs'), join(runtime, 'features-host.mjs'));
  for (const name of ['dsh-skill-product.mjs', 'dsh-office-product.mjs', 'dsh-authoring-native.mjs', 'dsh-workflow-product.mjs',
    'dsh-file-product.mjs', 'dsh-read-image.mjs', 'dsh-cad-product.mjs', 'dsh-media-native.mjs']) {
    await copyFile(join(host, name), join(runtime, name));
  }
  await cp(join(host, 'features'), join(runtime, 'features'), {
    recursive: true, filter: path => !path.endsWith('.test.mjs'),
  });
  // Replace the source-only TS loader with the official DSH projection and continuation text.
  await build({
    entryPoints: [join(modules, '@deepseek-ai/dsh-session-auto-resume/src/domain.ts')],
    outfile: join(runtime, 'features', 'session-auto-resume.mjs'),
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node24',
  });
  await copyFile(join(host, 'package.json'), join(runtime, 'package.json'));
  const cua = join(root, 'src-tauri', 'target', 'harness-cua');
  if (await access(join(cua, 'dsh-cua-windows.exe')).then(() => true, () => false)) {
    const payload = await readCuaPayload(cua);
    const destination = join(runtime, 'cua');
    await mkdir(destination);
    for (const name of payload.files) {
      await mkdir(resolve(destination, name, '..'), { recursive: true });
      await copyFile(join(cua, name), join(destination, name));
    }
  }
  await cp(modules, join(runtime, 'node_modules'), {
    recursive: true,
    filter: path => {
      const name = path.split(/[\\/]/).at(-1);
      if (['node-win-x64', '.bin'].includes(name)) return false;
      if (!staging) {
        const [pkg, ...parts] = relative(modules, path).split(sep);
        if (Object.hasOwn(cadDistribution, pkg) && parts.length) {
          const subpath = parts.join('/');
          return cadDistribution[pkg].some(file => file === subpath || file.startsWith(subpath + '/'));
        }
      }
      // NSIS uses the full source path when reading resources on Windows.
      // Long dependency paths are typically source maps or compiler declarations.
      return staging || !/(?:\.map|\.d\.[cm]?ts)$/i.test(name);
    },
  });
  // Validate the packaged client graph, including service dependencies not caught by imports.
  // Exercise the file reader after trimming CAD packages, with the shipped Node executable.
  execFileSync(join(runtime, 'node.exe'), ['--test', join(root, 'scripts/tests/runtime-artifact.check.mjs')], {
    env: { ...process.env, DRAWER_DSH_TURN_RUNTIME: runtime },
    cwd: runtime, stdio: 'inherit', windowsHide: true,
  });
  execFileSync(join(runtime, 'node.exe'), ['--test', join(root, 'scripts/tests/plugin-client-graph.check.mjs')], {
    env: { ...process.env, DRAWER_TEST_PLUGIN_HOST: join(runtime, 'capabilities.mjs') },
    cwd: runtime, stdio: 'inherit', windowsHide: true,
  });
  // Fixed upstream Python/wheel payload. Prepare in target and publish the complete tree,
  // never a host Python installation or a runtime.json-only placeholder.
  const primaryOutput = join(target, 'harness-primary-v3');
  await prepareHarnessPrimaryRuntime({ output: primaryOutput,
    cache: process.env.DSH_PRIMARY_RUNTIME_CACHE ?? join(target, 'primary-runtime-downloads') });
  await cp(join(primaryOutput, 'primary-runtime'), join(runtime, 'primary-runtime'), { recursive: true });
  await buildKeyShotRuntime(runtime, process.env.DSH_PRIMARY_RUNTIME_CACHE ?? join(target, 'primary-runtime-downloads'));
  // A Python smoke test alone misses metadata rejected by the packaged DSH loader.
  execFileSync(join(runtime, 'node.exe'), ['--input-type=module', '-e',
    "import {resolvePrimaryRuntime} from '@deepseek-ai/dsh-tool-workspace-dependencies'; await resolvePrimaryRuntime(process.argv[1])",
    join(runtime, 'primary-runtime')], { cwd: runtime, stdio: 'inherit', windowsHide: true });
  const cadOutput = join(target, 'harness-cad-v4');
  await prepareHarnessCadRuntime({output:cadOutput,primaryRuntime:join(primaryOutput,'primary-runtime'),
    cache:join(target,'cad-runtime-downloads')});
  await cp(join(cadOutput,'cad-runtime'),join(runtime,'cad-runtime'),{recursive:true});
  const mediaOutput = join(target,'harness-media-v1');
  await prepareHarnessMediaRuntime({output:join(mediaOutput,'media-runtime'),cache:join(target,'media-runtime-downloads'),npmCli:npm});
  await cp(join(mediaOutput,'media-runtime'),join(runtime,'media-runtime'),{recursive:true});
  await build({
    entryPoints: [join(modules, '@deepseek-ai/dsh-api-session-controller/src/commands.ts')],
    outfile: join(runtime, 'session-commands.mjs'),
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node24',
  });
  await build({
    entryPoints: [join(modules, '@deepseek-ai/dsh-cua-windows/src/native-runtime.ts')],
    outfile: join(runtime, 'windows-native-runtime.mjs'),
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node24',
  });
}
