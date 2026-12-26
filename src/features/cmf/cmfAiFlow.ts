import { loadLayerImage, makeLayerCanvas } from '../canvas/layers/canvasLayerAssets';
import { newDesktopChatModel, resolveAvailableChatModels } from '../chat/runtime/chatModelSelection';
import type { CmfAiResponse } from './cmfAiRequest';

export type CmfModelSettings = {
  model?: string;
  modelOptions?: string[];
  modelOptionsLoading?: boolean;
  onRefreshModelOptions?: () => Promise<unknown>;
};

export function cmfModelSelection(options: string[], configured: string, selected: string) {
  const preferred = newDesktopChatModel(configured, options);
  const models = resolveAvailableChatModels(options, preferred);
  const match = (value: string) => models.find(item => item.toLowerCase() === value.toLowerCase());
  return { models, model: match(selected) ?? match(preferred) ?? models[0] ?? '' };
}

// No cropping or padding: the returned anchors map directly onto this layer,
// independent of sheet zoom, callouts, and the other images in the project.
export async function prepareCmfVisionImage(source: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!/^data:image\/(?:png|jpe?g|webp);base64,/i.test(source)) throw new Error('请重新导入一张产品图。');
  const image = await loadLayerImage(source);
  signal.throwIfAborted();
  const { naturalWidth: w, naturalHeight: h } = image;
  if (!(w && h) || w * h > 24_000_000) throw new Error('请使用 2400 万像素以内的产品图。');
  const scale = Math.min(1, 1800 / Math.max(w, h));
  const { canvas, context } = makeLayerCanvas(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale)));
  try {
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const data = canvas.toDataURL('image/jpeg', .91);
    if (!data.startsWith('data:image/jpeg;base64,')) throw new Error('无法准备识别图片，请重新导入产品图。');
    return data;
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export function cmfUsageLabel(usage: CmfAiResponse) {
  const { totalTokens, inputTokens, outputTokens, settledCredits } = usage;
  const total = totalTokens ?? (inputTokens != null && outputTokens != null ? inputTokens + outputTokens : undefined);
  const tokens = total != null ? total.toLocaleString('zh-CN') + ' token'
    : inputTokens != null ? '输入 ' + inputTokens.toLocaleString('zh-CN') + ' token'
    : outputTokens != null ? '输出 ' + outputTokens.toLocaleString('zh-CN') + ' token' : '';
  return [tokens, settledCredits != null && settledCredits !== '' ? '已结算 ' + settledCredits + ' 积分' : ''].filter(Boolean).join(' · ');
}
