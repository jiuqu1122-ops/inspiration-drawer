// Adapted from DeepSeek Harness dsh-v0.2.3-alpha.4 (MIT; see LICENSE.DeepSeek).
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import lock from './lock.json' with { type: 'json' };

const requireHost = createRequire(new URL('../../src-tauri/harness-host/package.json', import.meta.url));

function removeTestDirectories(root, directory) {
  const removed = [];
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = `${directory}/${entry.name}`;
    if (entry.name === 'tests') {
      rmSync(join(root, path), { recursive: true });
      removed.push(path);
    } else removed.push(...removeTestDirectories(root, path));
  }
  return removed;
}

export function prunePrimaryRuntimePythonTests(sitePackages) {
  const Papa = requireHost('papaparse');
  for (const name of ['numpy', 'pandas']) {
    const record = join(sitePackages, `${name}-${lock.pythonPackages[name]}.dist-info`, 'RECORD');
    const { data, errors } = Papa.parse(readFileSync(record, 'utf8'), { delimiter: ',', skipEmptyLines: true });
    if (errors.length > 0 || data.length === 0 || !data.every(row => row.length === 3 && Boolean(row[0]))) {
      throw new Error(`primary runtime: invalid wheel RECORD: ${record}`);
    }
    const removed = removeTestDirectories(sitePackages, name);
    if (removed.length === 0) continue;
    const retained = data.filter(([path]) => !removed.some(directory => path.startsWith(`${directory}/`)));
    writeFileSync(record, `${Papa.unparse(retained, { newline: '\n' })}\n`);
  }
}
