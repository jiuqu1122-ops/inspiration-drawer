import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('a Windows Git checkout preserves every hashed runtime source byte', async () => {
  const target = join(root, 'src-tauri', 'target');
  await mkdir(target, { recursive: true });
  const temporary = await mkdtemp(join(target, 'runtime-checkout-'));
  try {
    const repository = join(temporary, 'repo');
    const checkout = join(temporary, 'fresh');
    await mkdir(repository);
    await mkdir(checkout);
    const run = (...args) => execFileSync('git', ['-C', repository, '-c', 'core.autocrlf=true', ...args], { windowsHide: true });
    run('init', '--quiet');
    const sources = ['scripts/harness-cua-window-focus.patch'];
    for (const folder of ['primary-runtime', 'media-runtime', 'cad-runtime']) {
      const prefix = 'scripts/' + folder;
      for (const entry of await readdir(join(root, prefix), { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) {
          sources.push(relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
        }
      }
    }
    for (const path of ['.gitattributes', ...sources]) {
      await mkdir(dirname(join(repository, path)), { recursive: true });
      await copyFile(join(root, path), join(repository, path));
    }
    run('add', '--', '.');
    run('checkout-index', '--all', '--prefix=' + checkout.replaceAll('\\', '/') + '/');
    for (const path of sources) {
      assert.deepEqual(await readFile(join(checkout, path)), await readFile(join(root, path)), path);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
