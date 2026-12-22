// A dedicated alpha.4 file-tool context. Only Native can select and pin the
// input. The other authoring tools never gain access to the attachment store.
import { Context } from '@deepseek-ai/cordis';
import * as ToolFs from '@deepseek-ai/dsh-tool-fs';
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { snapshot, withNativeDirectory } from './dsh-office-product.mjs';

const sourceLimit = 16 * 1024 * 1024;
const previewLimit = 1_450_000;
const eligible = request => request.supportsImages === true
  && ['workspace-write', 'danger-full-access'].includes(request.sandboxMode);

async function withImageReader(request, dshHome, use) {
  const ctx = new Context();
  let definition;
  let sourceSha256;
  const model = request.trustedReviewModel;
  const target = { displayPath: request.name === 'read_image' ? request.args?.file_path : request.args?.input };
  try {
    ctx.provide('tools', { register(tool) { if (tool.name === 'read_image') definition = tool; return () => {}; } });
    ctx.provide('workingDirectory', { ensure: async () => request.root });
    ctx.provide('systemPrompt', {});
    ctx.provide('llm', { resolveModelInfo: async (provider, id) => ({
      inputModalities: provider === 'wallet' && id === model && model && eligible(request) ? ['text', 'image'] : ['text'],
    }) });
    ctx.provide('fs', {
      async resolve(input) {
        if (!target.displayPath || input !== target.displayPath) throw new Error('No pinned image input.');
        return target;
      },
      async stat() { return { type: 'file', version: request.callId }; },
      processPath: () => target.displayPath,
      async readBytes(file, signal, limit) {
        if (file.displayPath !== target.displayPath) throw new Error('Image input changed.');
        const data = await snapshot(request.trustedInput, Math.min(sourceLimit, limit), signal);
        // Bind history to the same locked bytes that the SDK decoded, not to the
        // normalized image or a second read of a possibly changed source file.
        sourceSha256 = createHash('sha256').update(data).digest('hex');
        return data;
      },
    });
    await ctx.plugin(LocalAttachmentStore, { dshHome, maxImageBytes: sourceLimit, maxMessageImageBytes: sourceLimit,
      maxImageDimension: 8192, maxImagePixels: 24 * 1024 * 1024, normalizedImageMaxDimension: 1800,
      normalizedImageMaxPixels: 1800 * 1800, normalizedImageMaxBytes: previewLimit });
    await ctx.plugin(ToolFs, { read: false, readImage: true, write: false, edit: false, applyPatch: false });
    if (!definition) throw new Error('The official read_image tool is unavailable.');
    return await use(definition, ctx.attachments, () => sourceSha256);
  } finally { await ctx.fiber.dispose(); }
}

export async function imageReviewCatalog(request) {
  if (!eligible(request)) return [];
  // No files or attachment bytes are touched during catalog discovery.
  return withImageReader(request, tmpdir(), ({ name, description, parameters }) => {
    const fields = structuredClone(parameters);
    fields.additionalProperties = false;
    fields.properties.file_path.description += ' Prefer a path relative to the current conversation workspace or authorized project. Images from earlier turns are supported there (up to 16 MiB).'
      + ' Outside the workspace, Full access with no project requires a verified export under the user home directory. Print its absolute path alone on a line in the command that saves it.';
    return [{ name, description, parameters: fields, provider: 'dsh-native', requiredLevel: 'read' }];
  });
}

export async function reviewImage(request, context) {
  const { args, callId, trustedInput, trustedReviewModel: model } = request;
  const sourceInput = request.name === 'read_image' ? args?.file_path : args?.input;
  if (!eligible(request) || request.operation !== 'product_office_execute'
    || !Number.isSafeInteger(request.round) || request.round < 1 || typeof callId !== 'string' || !callId || callId.length > 300
    || typeof model !== 'string' || !model || typeof trustedInput !== 'string' || !isAbsolute(trustedInput)
    || typeof sourceInput !== 'string' || !sourceInput || Object.keys(args).length !== 1) {
    throw new Error('Image observations must be resolved by the Native conversation owner.');
  }
  const deadline = AbortSignal.timeout(55_000);
  const signal = context.signal ? AbortSignal.any([context.signal, deadline]) : deadline;
  signal.throwIfAborted();
  // The capability host has a Native account-scoped TEMP. The SDK commits an
  // attachment before rendering and verifies it on readback. The model only
  // receives that observation for this turn, not a persistent download link.
  const scratch = await mkdtemp(join(tmpdir(), 'read-image-'));
  try {
    return await withNativeDirectory(scratch, signal, false, () => withImageReader(request, scratch, async (tool, attachments, sourceDigest) => {
      const agent = { session: { requestHeader: () => undefined }, options: { provider:'wallet', model } };
      const input = { file_path: sourceInput };
      const value = await tool.execute(input, { agent, callId, signal });
      const [text, image] = await tool.output.render(input, value);
      if (text?.type !== 'text' || image?.type !== 'image' || value.path !== sourceInput
        || image.attachment.attachmentId !== value.image.attachmentId || image.attachment.bytes > previewLimit) {
        throw new Error('Invalid or oversized read_image result. Save a smaller preview and retry.');
      }
      const { data, ref } = await attachments.readImage(image.attachment, signal);
      signal.throwIfAborted();
      return { operation: 'image_view', sourceInput, imageCount: 1, text: text.text, image: ref,
        sourceSha256: sourceDigest(), sourcePath: trustedInput,
        nativeObservation: Buffer.from(data).toString('base64') };
    }));
  } finally { await rm(scratch, { recursive: true, force: true, maxRetries: 2 }); }
}
