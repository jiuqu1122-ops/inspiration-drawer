import { open, stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local';

export async function storeChatFile(ctx, { path, dshHome }, signal) {
  if (typeof path !== 'string' || !isAbsolute(path) || typeof dshHome !== 'string' || !isAbsolute(dshHome)) {
    throw new Error('需要有效的本地附件路径。');
  }
  if (!(await stat(path)).isFile()) throw new Error('请选择一个普通文件。');
  const source = await open(path, 'r');
  try {
    const before = await source.stat();
    if (!before.isFile()) throw new Error('请选择一个普通文件。');
    await ctx.plugin(LocalAttachmentStore, { dshHome });
    const read = source.createReadStream({ autoClose: false, signal });
    const reference = await ctx.attachments.saveFileStream({ name: basename(path), data: read, signal });
    const after = await source.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || reference.bytes !== before.size) {
      throw new Error('附件在读取期间改变，请重新添加。');
    }
    return { path: ctx.attachments.fileHostPath(reference), reference };
  } finally {
    await source.close();
  }
}
