import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';

// An npm update can move any package between nested and hoisted locations.
// Compare the actual bundle inputs, including deep paths in the installation.
const [expectedDir, installedDir] = process.argv.slice(2).map(dir => realpathSync(dir));
if (!expectedDir || !installedDir || expectedDir === installedDir) {
  throw new Error('Expected distinct build and installation directories');
}

async function digest(file, size) {
  const hash = createHash('sha256');
  if (size < 1024 * 1024) hash.update(readFileSync(file));
  else for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

let count = 0;
async function verifyDirectory(source) {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const file = join(source, entry.name);
    const name = relative(expectedDir, file);
    const target = join(installedDir, name);
    if (entry.isDirectory()) {
      // Tauri packs files, so directories emptied by stripping source maps can disappear.
      const folder = lstatSync(target, { throwIfNoEntry: false });
      if (folder && !folder.isDirectory()) throw new Error(`Invalid installation directory: ${name}`);
      await verifyDirectory(file);
      continue;
    }
    const actual = lstatSync(target);
    if (!entry.isFile() || !actual.isFile() || lstatSync(file).size !== actual.size
        || await digest(file, actual.size) !== await digest(target, actual.size)) {
      throw new Error(`Installed runtime differs from build at ${name}`);
    }
    count++;
  }
}

await verifyDirectory(expectedDir);
if (!count) throw new Error('Empty runtime build');
console.log(`Verified ${count} packaged runtime files in ${installedDir}`);
