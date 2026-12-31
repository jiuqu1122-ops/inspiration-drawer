import type { CanvasAiGeneratedOutput, CanvasImageItem } from '../../canvasModel';
import { parseCanvasAiModelChoiceValue } from '../../../utils/canvasAiConfig';
import { ChatCloudVideoFailed, imageOnlyVideoModel } from './chatLocalVideo';
import { ChatImagePendingError } from './chatImageOutputOperation';
import { createChatId } from '../model/chatTypes';
import { getStableAiImageResultSource } from '../../aiImageResultRecovery';

type ChatMediaToolName = 'generate_image' | 'edit_image' | 'generate_video';

type GeneratorRunOptions = {
  sourceItems: () => CanvasImageItem[];
  updateAi: (patch: Partial<NonNullable<CanvasImageItem['ai']>>, content?: string) => void;
  forceUpdateAi: (patch: Partial<NonNullable<CanvasImageItem['ai']>>, content?: string) => void;
  getLatestTarget: () => CanvasImageItem;
  showResultToast: boolean;
  clientRequestId: string;
  origin: 'chat';
  preferLocalImageOutputs: boolean;
  preferLocalMediaOutputs: boolean;
};

export const runChatMediaGeneration = async (input: {
  toolName: ChatMediaToolName;
  args: Record<string, unknown>;
  sourceItems: () => CanvasImageItem[];
  buildGeneratorNode: (
    position: { x: number; y: number },
    inputIds: string[],
    mediaType: 'image' | 'video',
  ) => CanvasImageItem;
  runGenerator: (
    target: CanvasImageItem,
    options: GeneratorRunOptions,
  ) => Promise<CanvasAiGeneratedOutput[]>;
}) => {
  const mediaType: 'video' | 'image' = input.toolName === 'generate_video' ? 'video' : 'image';
  const referenceGroups = [
    { values: input.args.referenceImages, type: 'image' as const, label: 'image' },
    { values: input.args.referenceVideos, type: 'video' as const, label: 'video' },
    { values: input.args.referenceAudios, type: 'file' as const, label: 'audio' },
  ];
  const referenceItems: CanvasImageItem[] = referenceGroups.flatMap(group => (
    Array.isArray(group.values) ? group.values : []
  ).map(String).map(value => value.trim()).filter(Boolean).map((source, index) => {
    const itemId = createChatId('chat-reference-item');
    const remote = /^(?:https?:|data:|asset:)/i.test(source);
    const sourceName = source.split(/[\\/]/).pop()?.split(/[?#]/)[0] || '';
    const name = group.type === 'file' && !/\.[a-z0-9]{2,5}$/i.test(sourceName)
      ? `Chat audio reference ${index + 1}.mp3`
      : sourceName || `Chat ${group.label} reference ${index + 1}`;
    return {
      id: createChatId('chat-reference-node'),
      item: {
        id: itemId,
        type: group.type,
        content: `Chat ${group.label} reference ${index + 1}`,
        name,
        ...(remote ? { url: source, sourceUrl: source } : { path: source }),
        createdAt: Date.now() + index,
        isQuickAccess: false,
      },
      x: 0,
      y: 0,
      width: 320,
      height: 240,
      inputs: [],
    };
  }));
  let latestTarget = input.buildGeneratorNode(
    { x: 24, y: 24 },
    referenceItems.map(item => item.id),
    mediaType,
  );
  if (mediaType === 'video' && imageOnlyVideoModel(input.args.model)) {
    throw new ChatCloudVideoFailed('所选模型只支持图片，无法生成云视频。');
  }
  const selectedModel = parseCanvasAiModelChoiceValue(String(input.args.model || '').trim());
  latestTarget = {
    ...latestTarget,
    item: { ...latestTarget.item, name: mediaType === 'video' ? 'Chat AI 视频' : 'Chat AI 图片' },
    ai: latestTarget.ai ? {
      ...latestTarget.ai,
      prompt: String(input.args.prompt || '').trim(),
      ...(selectedModel ? {
        provider: selectedModel.provider,
        model: selectedModel.model,
        credentialSource: selectedModel.source,
        providerChannelId: selectedModel.providerChannelId,
        providerCandidates: selectedModel.providerCandidates,
      } : String(input.args.model || '').trim() ? { model: String(input.args.model).trim() } : {}),
      ...(String(input.args.aspectRatio || '').trim() ? { aspectRatio: String(input.args.aspectRatio).trim() } : {}),
      ...(String(input.args.quality || '').trim() ? { quality: String(input.args.quality).trim() } : {}),
      ...(String(input.args.resolution || '').trim() ? { resolution: String(input.args.resolution).trim() } : {}),
      ...(mediaType === 'image' && input.args.outputFormat === 'gif' ? { outputFormat: 'gif' } : {}),
      ...(mediaType === 'image' && String(input.args.maskImage || '').trim() ? { maskImage: String(input.args.maskImage).trim() } : {}),
      ...(Number(input.args.count) > 0 ? { count: Math.min(4, Math.max(1, Math.round(Number(input.args.count)))) } : {}),
      ...(mediaType === 'video' && Number(input.args.duration) > 0 ? { duration: Number(input.args.duration) } : {}),
      ...(mediaType === 'video' && (input.args.inputMode === 'REF' || input.args.inputMode === 'FLF')
        ? { videoInputMode: input.args.inputMode }
        : {}),
    } : latestTarget.ai,
  };
  const patchTarget = (patch: Partial<NonNullable<CanvasImageItem['ai']>>, content?: string) => {
    latestTarget = {
      ...latestTarget,
      item: content === undefined ? latestTarget.item : { ...latestTarget.item, content },
      ai: latestTarget.ai ? { ...latestTarget.ai, ...patch } : latestTarget.ai,
    };
  };
  const clientRequestId = createChatId(`chat-${mediaType}`);
  const outputs = await input.runGenerator(latestTarget, {
    sourceItems: () => [...input.sourceItems(), ...referenceItems],
    updateAi: patchTarget,
    forceUpdateAi: patchTarget,
    getLatestTarget: () => latestTarget,
    showResultToast: false,
    clientRequestId,
    origin: 'chat',
    preferLocalImageOutputs: mediaType === 'image',
    preferLocalMediaOutputs: mediaType === 'video',
  });
  if (outputs.length === 0) {
    if (mediaType === 'image' && latestTarget.ai?.status === 'recovery') {
      throw new ChatImagePendingError(latestTarget.ai.imageClientRequestId || clientRequestId, latestTarget.ai.error);
    }
    if (mediaType === 'video' && latestTarget.ai?.status === 'error') {
      throw new ChatCloudVideoFailed(latestTarget.ai.error || '云视频生成已结束，未生成可用视频。');
    }
    throw new Error(latestTarget.ai?.error || (mediaType === 'video' ? '视频生成没有返回可用结果' : '本次生图尚未收到图片。'));
  }
  return {
    prompt: String(input.args.prompt || '').trim(),
    media: outputs.map(output => ({
      id: output.id,
      type: mediaType,
      path: output.path,
      // Keep a durable fallback even if the first download already produced an asset: URL.
      url: (mediaType === 'image' && getStableAiImageResultSource(output.sourceUrl)) || output.url || output.sourceUrl,
      thumbnail: output.thumbnail,
      assetId: output.id,
      prompt: output.prompt || String(input.args.prompt || '').trim(),
      name: output.name,
    })),
  };
};
