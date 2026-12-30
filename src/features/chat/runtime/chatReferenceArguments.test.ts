import { describe, expect, it } from 'vitest';
import type { ChatAttachment } from '../model/chatTypes';
import { resolveCanvasMediaArguments, resolveChatMaskAttachment, resolveChatReferenceArguments } from './chatReferenceArguments';

const attachments: ChatAttachment[] = [1, 2, 3].map(index => ({
  id: `attachment-${index}`,
  messageId: 'message-1',
  type: 'image',
  path: `C:\\source-${index}.png`,
  createdAt: index,
}));

describe('Chat reference argument resolution', () => {
  it('uses one exact canvas target and preserves native IDs outside the chat gallery', () => {
    const media = ['a', 'b'].map(id => ({ id, type: 'image' as const, assetId: 'asset-' + id }));
    expect(resolveCanvasMediaArguments({ mediaId: 'a' }, media)).toEqual({ mediaId: 'a', assetId: 'asset-a' });
    expect(resolveCanvasMediaArguments({ assetId: 'asset-a' }, media)).toEqual({ assetId: 'asset-a' });
    expect(resolveCanvasMediaArguments({ mediaId: 'node:output' }, media)).toEqual({ mediaId: 'node:output' });
    expect(resolveCanvasMediaArguments({}, [media[0]])).toEqual({ mediaId: 'a', assetId: 'asset-a' });
    expect(() => resolveCanvasMediaArguments({}, media)).toThrow('mediaId');
    expect(() => resolveCanvasMediaArguments({ mediaId: 'a', assetId: 'asset-b' }, media)).toThrow('同一份媒体');
  });

  it('respects manual and explicit mask IDs and never substitutes a different marked mask', () => {
    const masks = attachments.slice(1).map(image => ({ ...image, metadataJson: '{"role":"mask"}' }));
    const on = { imageMaskMode: 'on' as const };
    expect(resolveChatMaskAttachment(masks, {}, undefined, false)).toBeUndefined();
    expect(resolveChatMaskAttachment([attachments[0], masks[0]], on, undefined, false)).toBe(masks[0]);
    expect(() => resolveChatMaskAttachment(masks, on, undefined, false)).toThrow('maskAttachmentId');
    expect(() => resolveChatMaskAttachment(masks, { imageMaskMode: 'off' }, masks[0].id, false)).toThrow('未开启');
    expect(() => resolveChatMaskAttachment([attachments[0], masks[0]], {}, attachments[0].id, true)).toThrow('maskAttachmentId');
    expect(resolveChatMaskAttachment(masks.slice(0, 1), {}, undefined, true)).toBe(masks[0]);
    expect(resolveChatMaskAttachment(masks, on, masks[1].id, true)).toBe(masks[1]);
    expect(resolveChatMaskAttachment(masks, { ...on, imageMaskAttachmentId: masks[1].id }, masks[0].id, true)).toBe(masks[1]);
    expect(() => resolveChatMaskAttachment(masks, {}, undefined, true)).toThrow('maskAttachmentId');
    expect(() => resolveChatMaskAttachment(masks, on, 'missing', true)).toThrow('maskAttachmentId');
    expect(() => resolveChatMaskAttachment(masks, { ...on, imageMaskAttachmentId: 'missing' }, masks[0].id, false))
      .toThrow('maskAttachmentId');
  });

  it('does not use a newer image when the provided history ID is missing or the base is ambiguous', () => {
    const input = {
      toolName: 'edit_image', currentImageAttachments: attachments, historyCatalog: [attachments[0]],
      latestGenerated: { type: 'image' as const, id: 'latest', path: 'latest.png' },
    };
    for (const args of [{ sourceImageId: 'missing' }, { referenceImages: ['missing'] }, {}]) {
      expect(() => resolveChatReferenceArguments({ ...input, args })).toThrow('attachmentId');
    }
  });
  it.each(['generate_image', 'generate_image_variants'])('resolves only requested originals from the directory for %s', toolName => {
    const [upload, old, active] = attachments;
    const historyCatalog = [upload, { ...old, generated: true, assetId: 'generated-alias' }];
    const input = { toolName, historyCatalog, currentImageAttachments: [active], availableImageAttachments: [active] };
    for (const args of [{ attachmentIds: [old.id, upload.id] }, { referenceImages: ['generated-alias', upload.id] },
      { referenceImages: [old.id], attachmentIds: [upload.id, old.id] }]) {
      expect(resolveChatReferenceArguments({ ...input, args }).referenceImages).toEqual([old.path, upload.path]);
    }
    expect(resolveChatReferenceArguments({ ...input, args: {} }).referenceImages).toEqual([active.path]);
    expect(resolveChatReferenceArguments({ toolName, historyCatalog, currentImageAttachments: [], args: {} }))
      .not.toHaveProperty('referenceImages');
    expect(resolveChatReferenceArguments({ ...input, args: { useAttachedImages: false } })).not.toHaveProperty('referenceImages');
    for (const args of [{ attachmentIds: ['expired'] }, { referenceImages: ['expired'] },
      { referenceImages: [old.id], attachmentIds: ['expired'] }]) {
      expect(() => resolveChatReferenceArguments({ ...input, args })).toThrow('attachmentId');
      expect(() => resolveChatReferenceArguments({ ...input, args, historyCatalog: [] })).toThrow('attachmentId');
    }
    for (const args of [{ attachmentIds: [old.id] }, { referenceImages: [upload.id] }]) {
      expect(() => resolveChatReferenceArguments({ ...input, args: { ...args, useAttachedImages: false } })).toThrow('冲突');
    }
    for (const args of [{ attachmentIds: old.id }, { attachmentIds: [' '] }, { referenceImages: [null, old.id] }]) {
      expect(() => resolveChatReferenceArguments({ ...input, args })).toThrow('数组');
    }
  });
  it('accepts an asset alias only for a generated image available in this turn', () => {
    const generated = { ...attachments[0], generated: true, assetId: 'asset-1' };
    const input = { toolName: 'edit_image', currentImageAttachments: [], args: { sourceImageId: 'asset-1' } };
    expect(resolveChatReferenceArguments({ ...input, availableImageAttachments: [generated, ...attachments.slice(1)] })
      .referenceImages).toEqual([generated.path]);
    expect(() => resolveChatReferenceArguments({ ...input, availableImageAttachments: attachments })).toThrow('指定的图片');
  });
  it('resolves the selected historical source even with a newer upload and generation present', () => {
    const input = {
      toolName: 'edit_image', currentImageAttachments: attachments.slice(-1), availableImageAttachments: attachments,
      latestGenerated: { id: 'generated', type: 'image' as const, path: 'generated.png' },
    };
    expect(resolveChatReferenceArguments({ ...input, args: { sourceImageId: 'attachment-1' } }).referenceImages).toEqual([attachments[0].path]);
    expect(resolveChatReferenceArguments({ ...input, args: { attachmentIds: ['attachment-3', 'attachment-1'] } }).referenceImages)
      .toEqual([attachments[2].path, attachments[0].path]);
    expect(() => resolveChatReferenceArguments({ ...input, args: { sourceImageId: 'missing' } })).toThrow('指定的图片');
  });
  it('fills all current images only when a normal generation omitted references', () => {
    expect(resolveChatReferenceArguments({
      toolName: 'generate_image',
      args: { prompt: '综合参考这些图片生成一个设计' },
      currentImageAttachments: attachments,
    }).referenceImages).toEqual(attachments.map(item => item.path));
  });

  it('never overwrites explicit referenceImages', () => {
    expect(resolveChatReferenceArguments({
      toolName: 'generate_image',
      args: { prompt: '只处理一张', referenceImages: ['C:\\explicit.png'] },
      currentImageAttachments: attachments,
    }).referenceImages).toEqual(['C:\\explicit.png']);
    expect(resolveChatReferenceArguments({
      toolName: 'edit_image',
      args: { prompt: '不要引用附件', referenceImages: [], useAttachedImages: false },
      currentImageAttachments: attachments,
    }).referenceImages).toEqual([]);
  });

  it('treats an empty model-supplied reference list as omitted and restores the active images', () => {
    expect(resolveChatReferenceArguments({
      toolName: 'generate_image',
      args: { prompt: '做三个独立方向', referenceImages: [], attachmentIds: [] },
      currentImageAttachments: attachments,
    }).referenceImages).toEqual(attachments.map(item => item.path));
  });

  it('resolves chat media IDs in the reference list and keeps the previous edit base first', () => {
    const latestGenerated = { type: 'image' as const, id: 'canvas_ai_output_previous', path: 'C:/cache/previous.png' };
    const input = { toolName: 'edit_image', currentImageAttachments: attachments.slice(0, 1), latestGenerated };
    for (const extra of [{ referenceImages: ['attachment-1', latestGenerated.id] }, { attachmentIds: ['attachment-1'] }]) {
      expect(resolveChatReferenceArguments({ ...input, args: { sourceImageId: latestGenerated.id, ...extra } }).referenceImages)
        .toEqual([latestGenerated.path, attachments[0].path]);
    }
    expect(() => resolveChatReferenceArguments({ ...input, args: { referenceImages: ['canvas_ai_output_missing'] } }))
      .toThrow('指定的图片');
  });

  it('restores the same active references for independent image variants', () => {
    expect(resolveChatReferenceArguments({
      toolName: 'generate_image_variants',
      args: {
        sharedRequirements: '保持主体不变',
        variants: [{ name: '方向一', prompt: '哑光材质' }, { name: '方向二', prompt: '高光材质' }],
        referenceImages: [],
      },
      currentImageAttachments: attachments.slice(0, 1),
    }).referenceImages).toEqual(['C:\\source-1.png']);
  });

  it('resolves explicit attachment ids without exposing paths to the model schema', () => {
    expect(resolveChatReferenceArguments({
      toolName: 'generate_image',
      args: { prompt: '处理指定图片', attachmentIds: ['attachment-2'] },
      currentImageAttachments: attachments,
    }).referenceImages).toEqual(['C:\\source-2.png']);
  });

  it('keeps the selected mask attachment separate from ordinary reference images', () => {
    expect(resolveChatReferenceArguments({
      toolName: 'generate_image',
      args: { prompt: 'edit', maskAttachmentId: 'attachment-2' },
      currentImageAttachments: attachments,
    }).referenceImages).toEqual(['C:\\source-1.png', 'C:\\source-3.png']);
  });

  it('does not include the mask attachment when explicit reference attachment ids include it', () => {
    expect(resolveChatReferenceArguments({
      toolName: 'generate_image',
      args: { prompt: 'edit', maskAttachmentId: 'attachment-2', attachmentIds: ['attachment-1', 'attachment-2'] },
      currentImageAttachments: attachments,
    }).referenceImages).toEqual(['C:\\source-1.png']);
  });

  it('does not inject references into the batch tool', () => {
    expect(resolveChatReferenceArguments({
      toolName: 'batch_image_operation',
      args: { instruction: '逐张处理', mode: 'one_per_image' },
      currentImageAttachments: attachments,
    })).toEqual({ instruction: '逐张处理', mode: 'one_per_image' });
  });

  it('uses the previous generated image only for an attachment-free edit follow-up', () => {
    expect(resolveChatReferenceArguments({
      toolName: 'edit_image',
      args: { prompt: '再简洁一点' },
      currentImageAttachments: [],
      latestGenerated: { id: 'generated-1', type: 'image', path: 'C:\\generated.png' },
    })).toMatchObject({
      sourceImageId: 'generated-1',
      referenceImages: ['C:\\generated.png'],
    });
  });
});
