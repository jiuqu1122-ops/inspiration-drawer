import type { ChatAttachment, ChatGeneratedMedia, ChatVisionAttachment } from '../model/chatTypes';

export const resolveChatReferenceArguments = (input: {
  toolName: string;
  args: Record<string, unknown>;
  currentImageAttachments: ChatAttachment[];
  availableImageAttachments?: ChatVisionAttachment[];
  hasHistoryCatalog?: boolean;
  latestGenerated?: ChatGeneratedMedia;
  referencedTarget?: 'selected' | 'ambiguous';
}) => {
  if (!['generate_image', 'generate_image_variants', 'edit_image'].includes(input.toolName)) {
    return { ...input.args };
  }
  const args = { ...input.args };
  if (input.referencedTarget === 'ambiguous') throw new Error('尚未选定唯一的历史图片，请先确认要修改哪张。');
  if (args.useAttachedImages === false) {
    if (input.referencedTarget === 'selected') throw new Error('修改必须使用本轮选定的历史图片，请用已提供的 attachmentId。');
    return args;
  }
  const available: ChatVisionAttachment[] = input.availableImageAttachments ?? input.currentImageAttachments;
  const byId = new Map(available.map(image => [image.id, image]));
  for (const image of available) {
    if (image.generated && image.assetId && !byId.has(image.assetId)) byId.set(image.assetId, image);
  }
  const maskAttachmentId = String(args.maskAttachmentId || '').trim();
  const isReference = (attachment: ChatAttachment) => {
    if (attachment.id === maskAttachmentId) return false;
    try { return JSON.parse(attachment.metadataJson || '{}').role !== 'mask'; } catch { return true; }
  };
  const resolveSource = (value: string, allowPath: boolean): string[] => {
    const attachment = byId.get(value);
    if (attachment) return isReference(attachment) ? [attachment.path] : [];
    const generated = input.latestGenerated;
    if (generated?.type === 'image' && (value === generated.id || value === generated.assetId)) {
      return [generated.path || generated.url || ''].filter(Boolean);
    }
    if (allowPath && !/^(?:canvas_ai_output_|chat-attachment-)/i.test(value)
      && (!input.hasHistoryCatalog || /[\\/]|^data:image\/|\.(?:png|jpe?g|webp|gif|bmp|avif|svg)$/i.test(value))) return [value];
    throw new Error('指定的图片不在本轮可用的对话图片中。请核对目录中的 attachmentId，勿替换成其他图片。');
  };
  const list = (value: unknown) => Array.isArray(value) ? value.map(String).map(id => id.trim()).filter(Boolean) : [];
  const explicit = list(args.referenceImages);
  const ids = list(args.attachmentIds);
  const sourceId = String(args.sourceImageId || '').trim();
  if (explicit.length || ids.length || sourceId) {
    // Models may put an advertised media ID in referenceImages. Resolve it
    // before the generator sees it as a local filename. Keep an edit's base first.
    const sources = explicit.length ? explicit.flatMap(value => resolveSource(value, true))
      : ids.flatMap(id => resolveSource(id, false));
    if (sourceId && (input.toolName === 'edit_image' || !sources.length)) sources.unshift(...resolveSource(sourceId, false));
    const paths = [...new Set(sources)];
    if (!paths.length) throw new Error('请选择一张源图，蒙版需单独指定。');
    if (input.referencedTarget === 'selected' && paths.some(path => !input.currentImageAttachments.some(image => image.path === path))) {
      throw new Error('修改必须使用本轮选定的历史图片，请用已提供的 attachmentId。');
    }
    args.referenceImages = paths;
    return args;
  }
  const currentSources = input.currentImageAttachments.filter(isReference).map(attachment => attachment.path);
  if (input.hasHistoryCatalog && currentSources.length !== 1) {
    throw new Error('请根据对话和历史图片目录选择要编辑的原图，将对应的 attachmentId 传入 sourceImageId。');
  }
  if (currentSources.length) {
    args.referenceImages = currentSources;
  } else if (input.toolName === 'edit_image' && input.latestGenerated?.type === 'image') {
    args.sourceImageId = input.latestGenerated.id;
    args.referenceImages = [input.latestGenerated.path || input.latestGenerated.url].filter(Boolean);
  }
  return args;
};
