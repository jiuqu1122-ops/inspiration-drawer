import { describe, expect, it } from 'vitest';
import { isAnimatedGifRequest } from '../context/chatVisualIntent';
import { applyChatImageGenerationSettings, CHAT_AUTO_IMAGE_SETTING } from './chatImageGenerationSettings';

describe('applyChatImageGenerationSettings', () => {
  it('uses manually selected settings but keeps explicit per-request overrides', () => {
    expect(applyChatImageGenerationSettings(
      { prompt: 'A landscape', aspectRatio: '1:1' },
      { imageModel: 'model-a', imageAspectRatio: '16:9', imageResolution: '4k', imageQuality: 'high' },
    )).toEqual({ prompt: 'A landscape', model: 'model-a', aspectRatio: '1:1', resolution: '4k', quality: 'high' });
  });

  it('selects a capable model, wide ratio and high resolution for slide layout art', () => {
    expect(applyChatImageGenerationSettings(
      { prompt: '为演示文稿制作一张横版产品概念排版图，包含清晰文字和细节' },
      {
        imageModel: CHAT_AUTO_IMAGE_SETTING, imageAspectRatio: CHAT_AUTO_IMAGE_SETTING, imageResolution: CHAT_AUTO_IMAGE_SETTING,
        imageModelOptions: [
          { value: 'fast-model', label: '快速模型', aspectRatios: ['1:1'], resolutions: ['1k'] },
          { value: 'pro-model', label: '专业高清模型', aspectRatios: ['16:9'], resolutions: ['2k', '4k'] },
        ],
        imageAspectRatioOptions: ['1:1', '16:9'], imageResolutionOptions: ['1k', '2k', '4k'],
      },
    )).toMatchObject({ model: 'pro-model', aspectRatio: '16:9', resolution: '4k' });
  });

  it('maps an explicit display label to the provider value', () => {
    expect(applyChatImageGenerationSettings(
      { prompt: 'image', model: '专业高清模型' },
      { imageModelOptions: [{ value: 'provider-model-choice', label: '专业高清模型' }] },
    )).toMatchObject({ model: 'provider-model-choice' });
  });

  it('omits automatic settings when there is no supported model metadata', () => {
    expect(applyChatImageGenerationSettings(
      { prompt: 'image' },
      { imageModel: CHAT_AUTO_IMAGE_SETTING, imageAspectRatio: CHAT_AUTO_IMAGE_SETTING, imageResolution: CHAT_AUTO_IMAGE_SETTING },
    )).toEqual({ prompt: 'image' });
  });

  it('routes GIF requests to the capable model without changing still-image selection', () => {
    const settings = {
      imageModel: 'still', imageResolution: '4k', imageAspectRatio: '16:9',
      imageModelOptions: [
        { value: 'still', outputFormats: ['png'] },
        { value: 'animated', outputFormats: ['gif'], resolutions: ['1k'], aspectRatios: ['1:1'] },
      ],
    };
    expect(() => applyChatImageGenerationSettings({ model: 'still', outputFormat: 'gif' }, settings)).toThrow('指定模型不支持');
    expect(applyChatImageGenerationSettings({ outputFormat: 'gif' }, settings)).toMatchObject({
      outputFormat: 'gif', model: 'animated', resolution: '1k', aspectRatio: '1:1',
    });
    expect(applyChatImageGenerationSettings({}, settings).model).toBe('still');
    expect(() => applyChatImageGenerationSettings({ outputFormat: 'gif' }, { imageModel: 'still' })).toThrow('暂无可用的 GIF 图片模型');
  });

  it('selects the explicit or manually configured GIF-capable model ahead of the first match', () => {
    const imageModelOptions = [
      { value: 'first', outputFormats: ['gif'] },
      { value: 'explicit', label: 'Animation B', outputFormats: ['GIF'] },
      { value: 'manual', outputFormats: ['gif'], supportsMask: true },
    ];
    const settings = { imageModelOptions, imageModel: 'manual' };
    const args = { outputFormat: 'gif' };
    expect(applyChatImageGenerationSettings(args, settings).model).toBe('manual');
    expect(applyChatImageGenerationSettings({ ...args, model: 'Animation B' }, settings).model).toBe('explicit');
    expect(() => applyChatImageGenerationSettings({ ...args, model: 'explicit' }, {
      ...settings, imageMaskMode: 'on', imageMaskAttachmentId: 'mask',
    })).toThrow('指定模型不支持');
    expect(applyChatImageGenerationSettings(args, {
      ...settings, imageMaskMode: 'on', imageMaskAttachmentId: 'mask',
    }).model).toBe('manual');
  });

  it.each(['给我做个 GIF', '把这张图变成动图', '我要出动图，背景保持白色'])(
    'detects a GIF creation request in %s', text => expect(isAnimatedGifRequest(text)).toBe(true),
  );

  it.each(['怎么做 GIF', '不要动图，给我做静态图', '帮我写个 GIF 动图提示词'])(
    'leaves other GIF-related prompts untouched in %s', text => expect(isAnimatedGifRequest(text)).toBe(false),
  );

  it('keeps Mask off by default and requires an explicit capable model when enabled', () => {
    expect(applyChatImageGenerationSettings(
      { prompt: 'edit', maskImage: 'C:/mask.png' },
      { imageModel: 'model-a' },
    )).not.toHaveProperty('maskImage');
    expect(applyChatImageGenerationSettings(
      { prompt: 'edit', maskImage: 'C:/mask.png' },
      {
        imageModel: 'model-mask', imageMaskMode: 'on', imageMaskAttachmentId: 'mask-id',
        imageModelOptions: [{ value: 'model-mask', supportsMask: true }],
      },
    )).toMatchObject({ maskImage: 'C:/mask.png', maskAttachmentId: 'mask-id' });
  });

  it('rejects Mask mode when the selected model is not explicitly declared mask-capable', () => {
    expect(() => applyChatImageGenerationSettings(
      { prompt: 'edit' },
      { imageModel: 'model-a', imageMaskMode: 'on', imageMaskAttachmentId: 'mask-id', imageModelOptions: [{ value: 'model-a' }] },
    )).toThrow('未声明支持 Mask');
  });
});

it.each([
  JSON.stringify(['local', 'custom', 'archived']),
  JSON.stringify(['wallet', 'new-api', 'current', '', [{ source: 'local', model: 'archived' }]]),
])('requires a new wallet choice before applying saved or requested local routes', legacy => {
  const wallet = JSON.stringify(['wallet', 'new-api', 'current']);
  const options = [{ value: wallet, label: 'current' }];
  expect(() => applyChatImageGenerationSettings({ model: wallet }, { imageModel: legacy, imageModelOptions: options })).toThrow('重新选择钱包模型');
  expect(() => applyChatImageGenerationSettings({ model: legacy }, { imageModel: wallet, imageModelOptions: options })).toThrow('重新选择钱包模型');
  expect(() => applyChatImageGenerationSettings({ model: 'archived' }, {
    imageModel: wallet, imageModelOptions: [...options, { value: legacy, label: 'archived' }],
  })).toThrow('重新选择钱包模型');
  expect(applyChatImageGenerationSettings({}, { imageModel: wallet, imageModelOptions: options }).model).toBe(wallet);
});
