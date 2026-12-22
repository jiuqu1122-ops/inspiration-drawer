// Offline. Run with the bundled Node against source, or set DRAWER_FILE_RUNTIME
// to exercise the same SDK and DLL resolution as the staged features host.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const runtime = resolve(process.env.DRAWER_FILE_RUNTIME ?? 'src-tauri/harness-host');
const { handleFileProduct } = await import(pathToFileURL(join(runtime, 'dsh-file-product.mjs')));
const { imageReviewCatalog } = await import(pathToFileURL(join(runtime, 'dsh-read-image.mjs')));
const base = { accountId: 'a'.repeat(64), nativeRuntime: runtime, supportsImages: true, sandboxMode: 'workspace-write' };

test('only the official read_image schema is offered to authorized vision turns', async () => {
  const tools = await imageReviewCatalog(base);
  assert.deepEqual(tools.map(t => t.name), ['read_image']);
  assert.deepEqual(tools[0].parameters.required, ['file_path']);
  assert.equal(tools[0].parameters.additionalProperties, false);
  assert.equal(tools[0].parameters.properties.file_path.type, 'string');
  const pathHint = tools[0].parameters.properties.file_path.description;
  assert.match(pathHint, /conversation workspace or authorized project.*earlier turns/);
  assert.match(pathHint, /Full access with no project.*verified export.*absolute path/);
  assert.doesNotMatch(pathHint, /written this turn/);
  for (const disabled of [{ sandboxMode: 'read-only' }, { supportsImages: false }, { supportsImages: undefined }]) {
    assert.deepEqual(await imageReviewCatalog({ ...base, ...disabled }), []);
  }
});

test('SDK read_image returns real, bounded, metadata-free pixels and deletes transient attachments on every path',
  { skip: process.platform !== 'win32' }, async () => {
    const sharp = createRequire(join(runtime, 'package.json'))('sharp');
    const home = await mkdtemp(join(tmpdir(), 'native-image-'));
    const temp = join(home, 'private-temp');
    const root = join(home, 'workspace');
    const previous = { TEMP: process.env.TEMP, TMP: process.env.TMP };
    try {
      await mkdir(temp);
      await mkdir(root);
      process.env.TEMP = temp;
      process.env.TMP = temp;
      const file = '图表 01.png';
      const trustedInput = join(root, file);
      const context = { signal: new AbortController().signal, directory: join(home, 'state'), conversationKey: 'b'.repeat(64) };
      const request = { ...base, root, operation: 'product_office_execute', round: 1, callId: 'check-preview',
        trustedInput, trustedReviewModel: 'vision-test', name: 'read_image', args: { file_path: file } };
      const execute = (changes = {}) => handleFileProduct({ ...request, ...changes }, context);
      const pixels = await sharp({ create: { width: 2160, height: 1080, channels: 3, background: '#24a698' } })
        .withMetadata().png().toBuffer();
      assert.ok((await sharp(pixels).metadata()).exif);
      await writeFile(trustedInput, pixels);
      const result = await execute();
      assert.equal(result.sourceInput, file);
      assert.equal(result.sourcePath, trustedInput);
      assert.equal(result.sourceSha256, createHash('sha256').update(pixels).digest('hex'));
      assert.equal(result.operation, 'image_view');
      assert.equal(result.imageCount, 1);
      assert.equal(result.files, undefined);
      assert.ok(result.text.includes('<path>' + file + '</path>'));
      assert.ok(!result.text.includes(root));
      assert.match(result.text, /downscaled from 2160x1080/);
      const data = Buffer.from(result.nativeObservation, 'base64');
      assert.equal(result.image.attachmentId, 'sha256:' + createHash('sha256').update(data).digest('hex'));
      assert.equal(result.image.bytes, data.length);
      const metadata = await sharp(data).metadata();
      assert.equal(metadata.exif, undefined);
      assert.deepEqual([metadata.width, metadata.height], [1800, 900]);
      // A later turn can inspect the same on-disk bytes without touching the file.
      await utimes(trustedInput, 1_600_000_000, 1_600_000_000);
      const later = await execute({ round: 2, callId: 'revisit-preview' });
      assert.equal(later.sourceSha256, result.sourceSha256);
      assert.equal(later.nativeObservation, result.nativeObservation);
      const [r, g, b] = await sharp(data).resize(1).raw().toBuffer();
      assert.ok(Math.abs(r - 36) <= 4 && Math.abs(g - 166) <= 4 && Math.abs(b - 152) <= 4);
      const alias = await execute({ name: 'view_image', args: { input: file } });
      assert.equal(alias.nativeObservation, result.nativeObservation);
      assert.equal(alias.sourceSha256, result.sourceSha256);
      assert.equal(alias.sourcePath, trustedInput);
      const delivery = await execute({ name: 'present', args: { files: [{ path: file }] }, trustedInput: undefined });
      assert.equal(delivery.files[0].sha256, result.sourceSha256);
      const repeated = await execute({ name: 'present', args: { files: [{ path: delivery.files[0].path }] }, trustedInput: undefined });
      assert.equal(repeated.files[0].sha256, result.sourceSha256);
      assert.deepEqual(await readdir(temp), []);
      for (const invalid of [
        { accountId: '' }, { trustedReviewModel: '' }, { trustedInput: undefined }, { trustedInput: file },
        { supportsImages: false }, { sandboxMode: 'read-only' }, { args: { file_path: file, other: true } },
        { args: { input: file } }, { args: { file_path: 'wrong.jpg' } },
      ]) await assert.rejects(execute(invalid));
      await assert.rejects(handleFileProduct(request, { ...context, signal: AbortSignal.abort() }), /abort/i);
      await writeFile(trustedInput, 'invalid encoded image');
      await assert.rejects(execute());
      await writeFile(trustedInput, pixels);
      await link(trustedInput, join(root, 'other.png'));
      await assert.rejects(execute());
      assert.deepEqual(await readdir(temp), []);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(home, { recursive: true, force: true, maxRetries: 2 });
    }
  });
