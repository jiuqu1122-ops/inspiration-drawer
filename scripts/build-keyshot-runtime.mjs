import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { URL } from 'node:url';
import { downloadPrimaryRuntimeAsset, unpackPrimaryRuntimeWheel } from './build-harness-primary-runtime.mjs';
import { patchKeyshotBridge } from './keyshot-bridge-patch.mjs';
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
  const bridge = join(root, 'keyshotmcp', 'addin', 'MCP start.py');
  const patched = patchKeyshotBridge(await readFile(bridge));
  await writeFile(bridge, patched);
  const files = join(root, 'keyshotmcp', 'addin', 'MCP Files.py');
  const template = await readFile(new URL('keyshot-files.py', import.meta.url), 'utf8');
  await writeFile(files, template.replace('__DRAWER_START_SHA256__', createHash('sha256').update(patched).digest('hex')));
  await copyFile(new URL('keyshot-launch.py', import.meta.url), launcher);
  const python = join(runtime, 'primary-runtime', 'dependencies', 'python', 'python.exe');
  execFileSync(python, ['-I', '-B', '-S', '-c',
    `import runpy, sys
launcher = runpy.run_path(sys.argv[1])
import keyshotmcp
from keyshotmcp import server
assert keyshotmcp.__version__ == '1.1.1'
assert isinstance(server.get_connection(), launcher['DrawerConnection'])
assert server.mcp._mcp_server.lifespan is launcher['idle_lifespan']
assert runpy.run_path(sys.argv[2])['DRAWER_BRIDGE_REVISION'] == 'drawer-1'
assert callable(runpy.run_path(sys.argv[3])['start_files'])`, launcher, bridge, files],
  { cwd: root, timeout: 60000, windowsHide: true, stdio: 'inherit' });
}
