import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { downloadPrimaryRuntimeAsset, unpackPrimaryRuntimeWheel } from './build-harness-primary-runtime.mjs';
import wheels from './keyshot-wheels.json' with { type: 'json' };

// Windows x64 CPython 3.12. Keep dependencies and licenses separate from
// the sealed primary runtime. No pip, network or system Python at first use.
export async function buildKeyShotRuntime(runtime, cache) {
  const root = join(runtime, 'ks');
  await mkdir(root);
  for (const { url, sha256 } of wheels) {
    const wheel = await downloadPrimaryRuntimeAsset(url, sha256, cache);
    await unpackPrimaryRuntimeWheel(wheel, root);
  }
  const launcher = join(root, 'launch.py');
  await copyFile(new URL('keyshot-launch.py', import.meta.url), launcher);
  const python = join(runtime, 'primary-runtime', 'dependencies', 'python', 'python.exe');
  execFileSync(python, ['-I', '-B', '-S', '-c',
    "import runpy,sys; runpy.run_path(sys.argv[1]); import keyshotmcp.server, keyshotmcp; assert keyshotmcp.__version__ == '1.1.1'", launcher],
  { cwd: root, timeout: 60000, windowsHide: true, stdio: 'inherit' });
}
